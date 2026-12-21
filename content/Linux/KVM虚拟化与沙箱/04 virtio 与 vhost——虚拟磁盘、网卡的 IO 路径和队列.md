---
title: "04 virtio 与 vhost——虚拟磁盘、网卡的 IO 路径和队列"
date: 2026-12-21
tags: [Linux, KVM, 虚拟化, 性能优化]
keywords: [virtio, vhost, vhost-user, vdpa, vring, virtqueue, virtio-blk, virtio-scsi, virtio-net, ioeventfd, irqfd, MSI-X, multi-queue, packed virtqueue, O_DIRECT, cache mode]
aliases: [virtio 与 vhost, 虚拟磁盘与网卡的 IO 路径, virtio 队列与 vhost 后端]
---

# 04 virtio 与 vhost——虚拟磁盘、网卡的 IO 路径和队列

**摘要：**

在上一篇文章里，我们沿着 GVA、GPA 与 HPA 三层地址和气球回收，把虚机内存的账本对齐了一遍，而把 KVM、QEMU 与 libvirt 串起来的那条调用链，我也在 01 篇里拆过；今天进入设备层，看看虚机里的一次磁盘读写或网络收发，究竟怎样经过 vring 队列、通知与中断，最后落到宿主机的块设备或协议栈上。你在 Guest 里看到的 `vda` 与 `eth0` 并不是真实硬件，而是 virtio 规范约定的一套共享内存协议，vhost-net、vhost-user 与 vdpa 又把数据面从 QEMU 进程搬到了内核、独立进程或硬件上，队列数量、深度、通知抑制、缓存模式与中断分布共同决定了这条路径的延迟与吞吐；文章会沿着一次请求的生命周期展开，先拆开 vring 的描述符与索引，再走通知与中断、设备类型与后端形态，最后用队列、缓存与中断分布把这些参数放回现场，帮你在看到虚机磁盘或网卡性能异常时按层收敛到真正的那一段，文章同时会交代每种机制的版本边界与代价，让你在选型时知道哪些旋钮可以动、哪些前提不能假设。

## 从一次 MMIO 写说起：虚拟设备为什么要约定共享内存协议

在前一篇文章中，我为你详细讲解了 [[Linux/KVM虚拟化与沙箱/03 虚拟机内存——NUMA、HugePages、Balloon 与宿主机内存压力|虚拟机内存]] 的三层地址与回收路径；而把 KVM、QEMU 与 libvirt 三个角色串起来的那条调用链，我在 [[Linux/KVM虚拟化与沙箱/01 一台虚拟机如何运行——KVM、QEMU 与 libvirt 的职责与调用关系|一台虚拟机如何运行]] 那一篇里也已经拆过；今天我们把视角从 CPU 与内存转到设备，问一个更具体的问题：Guest 里的一次 `read()` 落到 `vda` 上之后，数据究竟经过哪些人、哪几次通知，才变成宿主机上的一次块设备请求。

先看不做任何约定的全模拟设备。Guest 以为自己在操作一块真实的 IDE 控制器或者 e1000 网卡，它按照真实硬件的编程模型去写寄存器、设置 DMA 地址、读状态位，而虚拟化层必须把这些访问一一截获下来，再翻译成对宿主机设备和内存的操作。

在 x86 上，Guest 对设备寄存器的访问通常落在 MMIO 或 PIO 区间，KVM 发现这个地址不属于 Guest 的 RAM，就会触发一次 VM Exit，把退出原因交给用户态的 QEMU 设备模型处理；QEMU 解释这次寄存器写之后，再通过 `KVM_RUN` 回到 Guest 继续执行。

KVM 判断一个地址是不是 MMIO，依据的是它注册的 Guest 内存槽：落在内存槽里的访问由页表处理，落在内存槽之外的访问才触发 `KVM_EXIT_MMIO` 或 `KVM_EXIT_IO`；所以设备寄存器放在 MMIO 区域时，Guest 的每一次寄存器写都可能变成一次退出。

你可以把这条路径想成一笔一笔记账：每写一个寄存器就要停下来问一次 QEMU，每设一次 DMA 地址又要停下来问一次，如果一块网卡每个数据包要访问十几个寄存器，那么发包吞吐越高，VM Exit 的次数就越多，宿主机 CPU 很快就消耗在退出与解释上。

全模拟的优点是兼容性，Guest 不需要安装任何专用驱动，老操作系统也能直接跑起来；但它的代价是每一次 I/O 都要多次陷入和解释，**在高吞吐场景里，真正昂贵的不是数据搬运，而是每笔请求都要经过退出与模拟。** 这也是半虚拟化要解决的问题。

半虚拟化换了一个思路：虚拟设备不再假装自己是某个具体型号的硬件，而是由 Guest 与宿主机共同遵守一套协议，双方在共享内存里放请求与响应，Guest 用专用驱动写队列，宿主机用专用后端读队列。

**virtio 的本质，是 Guest 与后端约定的一块共享内存和一套队列协议。** 只要双方都按规范读写这块内存，设备就不需要在每次 I/O 时被逐个寄存器地模拟。

这套规范由 OASIS 维护，1.0 版本在 2016 年成为正式标准，目前常见的是 1.2 版本；规范定义了设备类型、设备与驱动的特性位、配置空间以及 virtqueue 的格式，具体设备类型用设备 ID 区分，比如网卡是 1、块设备是 2、控制台是 3、SCSI 是 8、气球是 5、vsock 是 19、文件系统是 26。

传输层（transport）负责把 virtqueue 和设备配置空间暴露给 Guest，常见的几种形态是 virtio-pci、virtio-mmio 与 virtio-ccw；在 x86 服务器上你遇到的基本都是 virtio-pci，现代设备通过 PCI 能力结构把 common configuration、notify、ISR 与 device configuration 四块区域暴露出来，而 legacy 设备则依赖固定的 I/O 端口布局。

以 virtio-pci 的现代设备为例，驱动初始化时先读 `virtio_pci_common_cfg` 里的 `device_feature` 与 `num_queues`，再依次写 `queue_select`、`queue_size`、`queue_desc`、`queue_driver` 与 `queue_device` 来建立每个队列。`queue_enable` 置位之后设备才开始把这个队列当作可用队列，`queue_notify_off` 则决定 doorbell 地址的偏移，这套流程在 `drivers/virtio/virtio_pci_modern.c` 里可以逐行对照。

在宿主机上，你可以直接从 PCI 设备与驱动信息里认出它们。

```bash
$ lspci -nnk | grep -A3 -i virtio
00:04.0 Ethernet controller [0200]: Red Hat, Inc. Virtio network device [1af4:1000]
	Subsystem: Red Hat, Inc. Device [1af4:0001]
	Kernel driver in use: virtio_net
00:05.0 SCSI storage controller [0100]: Red Hat, Inc. Virtio SCSI [1af4:1004]
	Kernel driver in use: virtio_scsi
```

上面这段输出里，`1af4` 是 virtio 设备的厂商号，`1000` 与 `1004` 是 virtio-net 与 virtio-scsi 在过渡设备上的 ID，现代非过渡设备常用 `1041` 与 `1045`，`Kernel driver in use` 则告诉你 Guest 侧挂的是 `virtio_net` 还是 `virtio_scsi`；如果你看到的是一块 `e1000` 或者 `IDE` 控制器，那就还停留在全模拟路径上。

进入 Guest 之后，`ethtool -i` 还能给出驱动名与设备总线位置，用来确认设备确实走了半虚拟化路径。

```bash
$ ethtool -i eth0
driver: virtio_net
version: 1.0.0
bus-info: 0000:00:04.0
```

上面这组输出里的 `driver: virtio_net` 说明 Guest 用的是 virtio 网卡驱动，而不是 `e1000` 或 `igb` 这类全模拟驱动；如果 `bus-info` 对应的 PCI 设备在宿主侧是 `1af4:1000`，就说明这条路径是 virtio 前端加某个后端，接下来要确认的只是后端究竟在 QEMU、内核、独立进程还是硬件里。

接下来看特性协商。Guest 驱动与设备在初始化时各自给出自己支持的特性位，双方取交集写入 `guest_features`，随后设备把协商结果回写给驱动；`VIRTIO_F_VERSION_1` 表示按现代 virtio 1.0 语义工作，`VIRTIO_F_ACCESS_PLATFORM` 表示设备通过 IOMMU/IOVA 访问内存而不是直接用 Guest 物理地址，`VIRTIO_RING_F_INDIRECT_DESC` 允许间接描述符，`VIRTIO_RING_F_EVENT_IDX` 启用精细的通知抑制，`VIRTIO_F_RING_PACKED` 则切换到 packed virtqueue 格式。

驱动与设备的状态机就写在这些位里：驱动先置 `ACKNOWLEDGE`，再置 `DRIVER`，读取设备特性并写回自己接受的子集，然后置 `FEATURES_OK` 等待设备确认，最后在队列初始化完成后置 `DRIVER_OK`，设备才开始处理请求；如果 `FEATURES_OK` 之后设备清掉了这个位，就说明特性协商失败，驱动不能继续往下走。

当驱动置了 `VIRTIO_F_ACCESS_PLATFORM` 时，描述符里的 `addr` 不再是 Guest 物理地址，而是设备可见的 IOVA，宿主需要配置 IOMMU 或虚拟 IOMMU 来建立映射；vhost-user 后端还得通过 `VHOST_IOTLB_UPDATE` 一类消息同步这套映射，否则设备就会读到错误的地址。

把这些机制放进一张图里，全模拟与半虚拟化的差别就很直观了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph EMU["全模拟路径"]
        G1["Guest 原生驱动"] -->|"写寄存器"| X1["VM Exit"]
        X1 --> Q1["QEMU 设备模型解释"]
        Q1 -->|"KVM_RUN 返回"| G1
        Q1 --> D1["宿主机设备"]
    end
    subgraph PVR["virtio 半虚拟化路径"]
        G2["Guest virtio 驱动"] -->|"写 vring"| V2["共享内存队列"]
        V2 -->|"一次通知"| B2["后端：QEMU / vhost / vhost-user"]
        B2 --> D2["宿主机块层或协议栈"]
        B2 -->|"注入中断"| G2
    end

    classDef g fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef h fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class G1,G2,V2 g
    class Q1,B2,D1,D2 h
```

图 1 把两条路径放在一起对照，如上图所示，全模拟的每一次寄存器访问都可能变成一次 VM Exit，而 virtio 把请求的细节放进共享内存，Guest 只需要写描述符并通知一次，宿主机后端再批量取走请求；这个「一次通知取一批请求」的结构，正是后面所有队列与抑制机制的出发点。

那么，为什么最后胜出的是 virtio 而不是某个厂商的私有半虚拟化方案呢？原因并不只是性能：virtio 是开放规范，Linux 内核里有各个设备类型的成熟驱动，宿主机侧又同时存在 QEMU 用户态、内核态 vhost、独立进程 vhost-user 与硬件 vdpa 等多种后端，Guest 换后端不需要换驱动，平台换设备也不需要重写 Guest 内核。

这也带来它的边界：半虚拟化以 Guest 安装 virtio 驱动为前提，某些老系统或者特殊 Guest 没有驱动时只能退回全模拟，而全模拟设备依然会作为兼容性退路保留在 QEMU 里；另外，virtio 规范只约定接口，不保证实现性能，具体能跑多快取决于队列怎么配、通知怎么抑制、后端放在哪里。

从实现上看，Guest 侧的核心在 `drivers/virtio/virtio_ring.c` 与各设备驱动里，宿主侧的核心在 QEMU 的 `hw/virtio/`、内核的 `drivers/vhost/` 以及用户态后端的协议实现里；你排查问题时提到的每一个术语，几乎都能在这几处源码里找到对应的函数与状态位。

到这里，我们已经把「为什么需要 virtio」这个问题回答了；接下来要回答的是「一次请求如何在共享内存里被描述、被提交、被完成」，这就要求我们拆开 vring 的结构。

## vring 的账本：描述符、可用环与已用环

一个 virtqueue（常写作 vring）由三部分组成：描述符表（descriptor table）、可用环（available ring）与已用环（used ring）；**一个 virtqueue 就是驱动与设备共同维护的请求账本，双方只通过索引握手，不搬运请求本身。**

内核里的结构定义在 `include/uapi/linux/virtio_ring.h`，我们把它最核心的几个字段摘出来。

```c
/* include/uapi/linux/virtio_ring.h，节选简化 */
struct vring_desc {
    __virtio64 addr;    /* 缓冲区地址：GPA，启用 IOMMU 时为 IOVA */
    __virtio32 len;     /* 缓冲区长度 */
    __virtio16 flags;   /* NEXT / WRITE / INDIRECT 等标志 */
    __virtio16 next;    /* 链式描述符的下一项索引 */
};

struct vring_avail {
    __virtio16 flags;   /* 驱动可设置 NO_INTERRUPT */
    __virtio16 idx;     /* 驱动已提交到的位置 */
    __virtio16 ring[];  /* 可用描述符链的头索引 */
};

struct vring_used {
    __virtio16 flags;   /* 设备可设置 NO_NOTIFY */
    __virtio16 idx;     /* 设备已完成到的位置 */
    struct vring_used_elem ring[]; /* id 为头描述符索引，len 为写入字节数 */
};
```

上面这段结构里，`vring_desc` 描述「一段缓冲区在哪里、有多长、能不能写、下一段是谁」，`vring_avail` 由驱动写、设备读，`vring_used` 由设备写、驱动读；`idx` 是环形计数器，双方用 16 位无回绕比较来判断对方推进到了哪里，而 `ring[]` 里只存放描述符链的头部索引。

描述符可以串成链，这是 virtio 表达复杂请求的方式：`flags` 里的 `VRING_DESC_F_NEXT` 表示后面还有一段，`next` 指向下一项；`VRING_DESC_F_WRITE` 表示这一段是设备要往 Guest 内存里写数据的缓冲区，比如块设备的读缓冲区或者网卡的接收缓冲区。

内核在 `drivers/virtio/virtio_ring.c` 里为每个描述符维护一个 `desc_state`，记录它是空闲、在可用环里还是正在被设备使用；设备完成请求后会把这个描述符交还空闲链表，驱动回收时如果发现链上还有 `NEXT` 标志，就必须按链逐个释放，否则队列很快就会耗尽。

一个块设备的写请求通常由三段组成：头部描述符放请求类型、扇区号与保留字段，数据描述符指向要写出的内存页，状态描述符只有 1 字节、由设备填回执行结果；网卡发送一个包时，头部描述符指向 `virtio_net_hdr`，后面跟着报文所在的缓冲区，而接收方向则是驱动预先挂好空缓冲区等设备填充。

队列大小（queue size）是一个 16 位的值，规范要求它是 2 的幂，设备在配置空间里报告自己支持的最大队列大小，驱动再协商出实际使用的大小；常见设备默认是 256 个描述符，你可以把它理解成账本有多少行，行数决定了同一时刻能挂出多少笔未完成请求。

队列大小在初始化时由驱动写入 `queue_size`，设备会检查它是否超过自己报告的最大值，并据此分配描述符表、可用环与已用环；这也是为什么 virtio 队列的所有索引运算都要对 `qsz` 取模，而 `qsz` 又必须保持 2 的幂。

这里有一个常被忽略的布局细节：现代 virtio 的 split virtqueue 对三部分有明确对齐要求，描述符表按 16 字节对齐、可用环按 2 字节对齐、已用环按 4 字节对齐，而 legacy 传输要求按页（Queue Align，通常是 4096 字节）对齐；对齐的目的是让双方对同一段内存的读写满足原子性与缓存行边界，避免出现「索引跨在两个缓存行之间」的半写状态。

同样重要的是缓存行争用：`avail->idx` 由驱动频繁写，`used->idx` 由设备频繁写，如果它们落在同一个缓存行里，两个 CPU 核就会不断把这条缓存行抢来抢去；因此实现上会把驱动写区和设备写区分开摆放，规范里的对齐与填充规则，本质上也是在为这件事服务。

读写顺序则要靠内存屏障来保证。驱动在写描述符内容之后、更新 `avail->idx` 之前要执行一次写屏障，设备看到新的 `idx` 之后要执行读屏障才能去读描述符；设备在写 `used` 元素之后、更新 `used->idx` 之前同样要有屏障，驱动看到新的 `used->idx` 后才能读取完成元素，这些屏障在 Linux 里通常写成 `virtio_wmb()`、`virtio_rmb()` 与 `smp_store_release()` 一类操作。

描述符里的地址最终要经过一层转换才能变成设备可访问的地址：没有 IOMMU 时它是 Guest 物理地址，由 QEMU 或 vhost 通过内存区域查表转成宿主虚拟地址；启用 IOMMU 或 vIOMMU 时它是 IOVA，KVM 与 vhost 需要通过 IOTLB 把它翻译成宿主地址，映射缺失或者过期会让设备读写到错误位置，甚至让 DMA 直接失败。

把一个请求从准备到完成的过程写成简化伪代码，账本的记账顺序就很清楚了。

```c
/* 简化示意：驱动提交一个请求并回收完成项 */
head = get_free_desc();                    /* 从空闲链表取描述符 */
desc[head].addr  = virt_to_phys(buf);      /* 准备请求内容 */
desc[head].len   = sizeof(*buf);
desc[head].flags = VRING_DESC_F_NEXT;
desc[head].next  = data_desc;
avail->ring[avail->idx % qsz] = head;      /* 记入可用环 */
virtio_wmb();
avail->idx++;                              /* 发布新索引，再通知设备 */
virtqueue_notify(vq);

while (used->idx != last_used) {           /* 回收已完成项 */
    elem = &used->ring[last_used % qsz];
    reclaim_desc_chain(elem->id, elem->len);
    last_used++;
}
```

上面这段伪代码省略了锁、错误处理与描述符状态机，但保留了三次关键动作：驱动先把描述符内容准备好，再把头索引写进可用环并推进 `avail->idx`，最后通知设备；设备完成后把 `id` 与 `len` 写进已用环并推进 `used->idx`，驱动再按 `used->idx` 回收缓冲区。

错误路径同样在这本账上：设备执行失败时会把非零状态写进状态字节并在已用环里标记完成，驱动读到状态后再决定重试还是上报；如果描述符链本身不合法，比如越界、长度超过缓冲区或者循环指向自己，宿主后端必须在取描述符时拒绝，这也是 `vhost_get_vq_desc()` 里要做大量边界检查的原因。

除了直接用一个描述符描述一段缓冲区，virtio 还支持间接描述符（indirect descriptor）：`flags` 里置 `VRING_DESC_F_INDIRECT` 时，这个描述符的 `addr` 指向一张放在 Guest 内存里的描述符表，设备把这张表当作真正的描述符链来遍历；这样做的好处是外层只占用一个描述符槽位，适合描述「一份请求由很多小段组成」的场景，代价是多一次内存跳转与一次潜在的缓存缺失。

virtio 1.1 又引入了 packed virtqueue，把描述符表、可用环与已用环合并成一个由描述符组成的环，每个描述符里带 `AVAIL`、`USED` 标志与环回计数，用「写指针」的推进来表示可用与已用的切换；它改善的是缓存局部性，因为驱动与设备读写的是同一批描述符所在的行，而不是三块分离的数组，但 packed 队列的协商与兼容性要求更高，截至常见内核与 QEMU 版本，生产环境中 split virtqueue 仍是默认与主流，开启 packed 需要设备、驱动与后端都支持。

packed 队列的兼容性问题是它把「队列格式」变成了又一个需要协商的特性：Guest 驱动、设备与后端三方只要有一方不支持 `VIRTIO_F_RING_PACKED`，队列就会退回 split 格式；你在现场看到 `ethtool` 或 `virsh dumpxml` 里没有 packed 相关配置，往往就是这种默认回退的结果。

我们可以用一张图把 vring 的三块区域与一条描述符链画出来。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph VQ["一个 virtqueue（split 格式）"]
        A["avail ring<br/>flags / idx / ring[]"] -->|"ring[i] 指向头描述符"| D0["desc[0]<br/>NEXT -> desc[1]"]
        D0 --> D1["desc[1]<br/>NEXT -> desc[2]"]
        D1 --> D2["desc[2]<br/>WRITE 状态字节"]
        D2 -->|"完成时写入 id 与 len"| U["used ring<br/>flags / idx / ring[]"]
    end
    subgraph MEM["Guest 内存"]
        B0["请求头：类型、扇区"]
        B1["数据缓冲区"]
        B2["状态字节"]
    end
    D0 -.-> B0
    D1 -.-> B1
    D2 -.-> B2

    classDef q fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef m fill:#6272a4,stroke:#50fa7b,color:#f8f8f2
    class A,U,D0,D1,D2 q
    class B0,B1,B2 m
```

图 2 展示了一个块设备请求的典型形态，如上图所示，可用环只记录头描述符的索引，描述符链把请求头、数据区与状态字节串成一笔完整的请求，设备处理完之后把完成信息写回已用环；驱动全程只写描述符与索引，并不把请求结构复制给设备，**这种用索引交换请求的方式，就是 virtio 替换寄存器模拟的根本原因。**

在 Guest 里，你也能看到 virtqueue 对应的多队列结构，比如一块多队列 virtio-blk 会为每个队列暴露一个 `mq` 目录。

```bash
$ ls /sys/block/vda/mq/
0  1  2  3

$ cat /sys/block/vda/queue/nr_requests
128

$ ls /sys/block/vda/queue/
add_random  discard_granularity  io_poll  max_sectors_kb  nr_requests  scheduler
```

上面这段输出说明 Guest 的 `vda` 驱动识别到了四个硬件队列，`nr_requests` 是块层每个队列的请求上限，它和 virtio 队列深度不是同一个参数：前者约束 Guest 块层排队，后者约束 Guest 与设备之间共享内存里的描述符数量，调优时把两者混为一谈，很容易出现「块层已经排满、设备队列却还没吃满」的情况。

到这里，请求已经被描述进 vring 了，但设备还什么都不知道；接下来必须有人去敲对方的门，也就是通知（notify）与中断（interrupt）这两件事。

## 通知与中断：kick、ioeventfd、irqfd 与抑制

当 Guest 驱动把 `avail->idx` 推进之后，它需要调用 `virtqueue_notify()` 通知设备；在 virtio-pci 上，这个动作通常是往设备的 notify 区域写一个值，或者写一个 doorbell 寄存器，具体写哪个地址由设备配置空间里的通知能力（notify capability）给出。

通知的原始路径是：Guest 写 notify 地址触发 VM Exit，KVM 把退出交给 QEMU，QEMU 发现这是某个 virtqueue 的通知，于是去处理这个队列；如果每次 I/O 都要经历一次「退出到用户态再处理」，那么即便描述符已经放在共享内存里，通知本身仍然是一笔不小的开销。

为了绕开这次退出，KVM 与 vhost 引入了 ioeventfd：宿主在 KVM 里注册一个 `KVM_IOEVENTFD` 项，把某段 Guest 物理地址（或者 PIO 端口）与一个 eventfd 关联起来；Guest 再写这段地址时，KVM 不再把 vCPU 退出到用户态，而是直接向 eventfd 写入一个计数，唤醒等待在这个 eventfd 上的线程。

```c
/* 简化示意：QEMU/vhost 侧把 notify 地址注册成 ioeventfd */
struct kvm_ioeventfd ioe = {
    .addr = notify_gpa,          /* Guest 写这个地址表示 kick */
    .len  = 2,
    .datamatch = 0,
    .fd   = kick_fd,             /* eventfd，后端阻塞读它 */
    .flags = KVM_IOEVENTFD_FLAG_DATAMATCH,
};
ioctl(vm_fd, KVM_IOEVENTFD, &ioe);
```

上面这段代码里，`notify_gpa` 是 notify 区域在 Guest 物理地址空间里的位置，`kick_fd` 是后端等待的 eventfd；注册之后，Guest 的一次 `virtqueue_notify()` 在内核里就变成了一次 eventfd 写入，vCPU 不需要退出，代价是 eventfd 唤醒仍然要经过调度器，只是路径短了很多。

ioeventfd 解决的是「Guest 写通知不退出」这一半问题，它把通知变成了内核里的一次 eventfd 写入；但后端被唤醒之后仍然要读内存、取描述符、发起真正的 I/O，真正的吞吐瓶颈往往在这一段而不是通知本身，这也是为什么只盯着 `KVM_IOEVENTFD` 的收益往往看不到全貌。

数据被设备处理完之后，设备要通知驱动「请求完成了」，这一步的中断注入同样可以绕开 QEMU：KVM 的 `KVM_IRQFD` 把一个 eventfd 与一个 Guest 中断（通常是一个 MSI-X 向量）绑定，后端只要向这个 eventfd 写一下，KVM 就往 Guest 注入对应的 MSI-X 中断。

```c
/* 简化示意：把完成 eventfd 绑定到 Guest 的 MSI-X 中断 */
struct kvm_irqfd irq = {
    .fd  = call_fd,       /* 后端完成请求后写这个 eventfd */
    .gsi = 5,             /* Guest 侧的全局系统中断号 */
    .flags = 0,
};
ioctl(vm_fd, KVM_IRQFD, &irq);
```

这段伪代码对应的是中断路径上的注册动作：后端的完成线程写完 `used` 环之后，向 `call_fd` 写入一次，KVM 直接把这个信号翻译成一条 MSI-X 消息投给目标 vCPU，而不是先唤醒 QEMU、再由 QEMU 去调用 `KVM_SET_GSI_ROUTING` 或 `KVM_SIGNAL_MSI`。

irqfd 与 ioeventfd 是一对方向相反的机制：一个把 Guest 的写通知转成 eventfd 唤醒后端，一个把后端的 eventfd 写转成 Guest 的中断注入；**两者都依赖 `eventfd` 这个内核对象，也都是现代 virtio-pci 设备能在不退出 vCPU 的情况下完成一轮 I/O 的前提。**

vhost-net 在后端侧要把这两条 eventfd 通路搭起来，靠的是 `/dev/vhost-net` 上的一组 ioctl。

```c
/* 简化示意：vhost 初始化的关键步骤 */
ioctl(vhost_fd, VHOST_SET_OWNER, 0);
ioctl(vhost_fd, VHOST_SET_MEM_TABLE, &mem);       /* Guest 内存映射表 */
ioctl(vhost_fd, VHOST_SET_VRING_ADDR, &vring);    /* 每个队列的地址 */
ioctl(vhost_fd, VHOST_SET_VRING_NUM, &qsz);
ioctl(vhost_fd, VHOST_SET_VRING_KICK, &kick_fd);  /* Guest -> Host 通知 */
ioctl(vhost_fd, VHOST_SET_VRING_CALL, &call_fd);  /* Host -> Guest 中断 */
```

上面这组 ioctl 做的是「把 Guest 的队列交给内核里的 vhost 后端」：`VHOST_SET_MEM_TABLE` 告诉 vhost 哪些 GPA 区间对应哪块宿主虚拟地址，`VHOST_SET_VRING_ADDR` 与 `VHOST_SET_VRING_NUM` 给出每个队列的起始位置与大小，最后两个调用把 kick 与 call 的 eventfd 绑上，之后 Guest 与 vhost 就可以只通过共享内存与 eventfd 协作。

内存表与 vring 地址不是一次性配置完就永远不变的：Guest 内存热插拔、vIOMMU 映射变化或者迁移恢复之后，QEMU 都会重新下发 `VHOST_SET_MEM_TABLE` 或对应的 IOTLB 消息，vhost 再据此更新自己的地址翻译；如果这一步漏掉，现象通常是后端读到全零或者陈旧的数据。

vhost 的处理线程是内核里以 `vhost-<pid>` 命名的 kthread，它等待 kick eventfd，被唤醒后从可用环里批量取出描述符，交给块层或者 `tun` 设备，完成后再写入已用环并写 call eventfd；如果后端是 QEMU 用户态，这个循环就跑在 QEMU 的主循环或者某个 iothread 里，每次唤醒都意味着一次上下文切换到用户态进程。

在 vhost-net 里，每个队列对还会对应一个 `tun` 设备的队列，多队列 virtio-net 会打开多个 `tun` 队列，让不同 vCPU 的包进入不同的队列；`tun` 设备的 `IFF_MULTI_QUEUE` 标志与 `vhost_net` 的队列绑定关系，决定了包从 vring 到宿主协议栈之后还能不能保持并行。

通知路径虽然比全模拟短，但它仍然有成本：一次 eventfd 写入会触发唤醒、跨核 IPI 与调度延迟，`avail->idx` 与 `used->idx` 所在缓存行也会在核间来回迁移，如果每个小请求都通知一次，那么高速小包或者高 IOPS 场景里，通知本身就会吃掉大量 CPU 时间。

因此 virtio 提供了通知抑制（notification suppression），而且分成两个方向：驱动可以告诉设备「暂时别给我中断」，设备也可以告诉驱动「暂时别 kick 我」。最早的做法是在 `avail->flags` 里置 `VRING_AVAIL_F_NO_INTERRUPT`，在 `used->flags` 里置 `VRING_USED_F_NO_NOTIFY`，这两个标志简单直接，但粒度很粗，只在「开中断」与「关中断」之间切换。

legacy 设备的另一个差异是中断方式：老式 virtio-pci 使用 INTx 中断，中断线共享且注入路径更长，现代 virtio-pci 使用 MSI-X，每个队列可以有独立的向量；`vectors` 参数、MSI-X 表大小与 Guest 中断处理器的分配，共同决定了多队列能不能把中断真正分散开。

更精细的机制是 `VIRTIO_RING_F_EVENT_IDX`（event index）：驱动在可用环的末尾放一个 `used_event` 字段，告诉设备「当你的 `used->idx` 超过这个位置时再中断我」；设备在已用环的末尾放一个 `avail_event` 字段，告诉驱动「当你的 `avail->idx` 超过这个位置时再通知我」。

```c
/* 简化示意：vring_need_event 判断是否需要通知/中断 */
static inline int vring_need_event(__u16 event_idx, __u16 new_idx, __u16 old)
{
    return (__u16)(new_idx - event_idx - 1) < (__u16)(new_idx - old);
}
```

上面这个比较是 event index 的核心：它用 16 位无符号数的差值来判断「新索引是否已经越过对方设置的阈值」，只要没越过就不需要产生通知；这样驱动可以一次攒多个请求再 notify，设备也可以一次完成多个请求再中断，同时还能保证「攒到阈值必须通知」的延迟上界。

`used_event` 与 `avail_event` 并不是单独的结构，而是被安放在可用环与已用环的末尾、紧跟在 `ring[]` 之后的一个 16 位字段；只有双方都协商了 `VIRTIO_RING_F_EVENT_IDX`，驱动与设备才会按这个位置来判断是否需要通知，否则还是退回 `NO_INTERRUPT` 与 `NO_NOTIFY` 那套粗粒度标志。

我们来算一笔账。假设一块设备每秒完成 10 万次小 I/O，如果每次 I/O 都要触发一次通知与一次中断，而每次通知加中断的平均代价按 5 微秒计，那么每秒仅通知就要消耗约 0.5 秒 CPU 时间，相当于半个核；如果把通知抑制到每 16 个请求一次，通知次数降到每秒 6250 次，通知开销降到约 0.03 秒，但最后一个请求可能要多等前面 15 个请求的处理时间。

这个算例里的数字是假设值，但它揭示的取舍是真实的：**抑制不是免费的吞吐，而是用最后一个请求的等待时间买通知次数的下降。** 延迟敏感的业务需要更小的抑制度，吞吐敏感的业务可以接受更大的批处理，这就是为什么队列参数必须按业务分级。

中断向量与队列的对应关系也在这里体现。virtio-net 的多队列实现会为每个队列对申请 MSI-X 向量，除了收发队列之外还有配置队列与控制队列的向量，因此你在 Guest 里看到的 `/proc/interrupts` 名字通常像 `virtio0-input.0`、`virtio0-output.0`、`virtio0-config`，virtio-blk 则通常是 `virtio1-req.0` 这样的名字。

```bash
# Guest 内部：看每个 virtqueue 的中断落在哪个 CPU 上
$ grep virtio /proc/interrupts
 45:     812341     0     0     0   PCI-MSI  virtio0-input.0
 46:          0 798342     0     0   PCI-MSI  virtio0-output.0
 47:     120334     0     0     0   PCI-MSI  virtio0-config

# 宿主侧：看 QEMU 线程与 vhost 线程的 CPU 占用
$ ps -T -p $(pgrep -f qemu-system-x86_64) -o tid,comm,pcpu | head -8
  TID COMMAND         %CPU
 9123 qemu-system-x   12.4
 9124 CPU 0/KVM        3.1
 9126 vhost-9123       9.8
```

上面第一段输出说明这个网卡的接收队列中断全部落在了 CPU 0，发送队列中断落在 CPU 1；如果 Guest 有 8 个 vCPU 却只有 4 个队列，甚至所有向量都挤在 CPU 0 上，那么多队列带来的并行度就会被中断处理串行化吃掉；第二段输出里的 `vhost-9123` 是内核态 vhost 的工作线程，`qemu-system-x` 则是 QEMU 主循环，不同后端形态下你要盯的线程是不一样的。

中断处理本身也不是「中断一到就处理一个包」：virtio-net 的接收路径使用 NAPI，中断只负责把队列标记为有待处理数据并唤醒软中断，随后在 `net_rx_action()` 里批量轮询 vring 取出多个包；这个机制与物理网卡的 NAPI 是同一套逻辑，只不过轮询的对象从网卡描述符环变成了 virtqueue。

对于多队列网卡，Guest 内的 `ethtool -l` 会显示当前队列数与上限，`ethtool -S` 则给出每个队列的收发计数。

```bash
$ ethtool -l eth0
Channel parameters for eth0:
Pre-set maximums:
RX: 0  TX: 0  Other: 1  Combined: 8
Current hardware settings:
RX: 0  TX: 0  Other: 1  Combined: 4

$ ethtool -S eth0 | grep -E 'queue_[0-9]+_(rx|tx)_packets'
rx_queue_0_packets: 1823412
rx_queue_1_packets:   98214
tx_queue_0_packets:  991201
tx_queue_1_packets:  812044
```

上面这组输出里，`Combined: 4` 表示当前协商出 4 个收发队列，但 `rx_queue_0_packets` 远高于其他队列，这说明流量没有均匀散开，可能是 Guest 侧的中断亲和性或 XPS/RPS 配置导致发包与收包集中到某一个队列；排查多队列性能时，只看总量是不够的，必须按队列看分布，再回到宿主侧看对应的 MSI-X 中断与 vhost 线程落在哪颗核上。

这张图把一次请求在 Guest、KVM、vhost 后端与设备之间的通知与中断路径串了起来。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph G["Guest"]
        D["virtio 驱动"] -->|"写 avail.idx"| R["vring"]
        I["中断处理"] -->|"读 used.idx"| R
    end
    subgraph K["KVM 内核"]
        IOE["ioeventfd"] -->|"eventfd 唤醒"| VH["vhost 工作线程"]
        IRQ["irqfd"] -->|"注入 MSI-X"| I
    end
    R -->|"notify 写 doorbell"| IOE
    VH -->|"取描述符、执行 I/O"| DEV["块层或 tap 设备"]
    DEV -->|"完成请求"| VH
    VH -->|"写 used 环并写 call eventfd"| IRQ

    classDef g fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef h fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class D,R,I g
    class IOE,VH,IRQ,DEV h
```

图 3 展示的是内核态 vhost 的典型数据路径，如上图所示，Guest 的 kick 通过 ioeventfd 直接唤醒 vhost 线程，vhost 处理完请求后把完成信息写回已用环，再通过 irqfd 让 KVM 把 MSI-X 中断投给 Guest；QEMU 进程在这条数据路径上几乎不出现，只有控制路径上的设备配置、队列地址设置与迁移状态保存需要它参与。

不过，通知与中断只是把请求送进送出的方式，真正决定「这笔请求去做什么」的，是设备类型本身：块设备与网卡虽然共用同一套 vring 结构，但描述符的含义、队列的组织与后端的实现都不一样。

## 设备类型与后端形态：从 virtio-blk、virtio-net 到 vhost-user 与 vDPA

块设备是最容易理解的 virtio 设备，它的每个请求由 `struct virtio_blk_req` 描述，里面包含请求类型（读、写、flush、discard 等）、起始扇区号、数据区与一个状态字节；Guest 驱动把请求挂到某个 virtqueue 上，设备处理后把状态字节写回，由驱动检查结果。

```c
/* include/uapi/linux/virtio_blk.h，节选简化 */
struct virtio_blk_req {
    __virtio32 type;      /* VIRTIO_BLK_T_IN / OUT / FLUSH / DISCARD */
    __virtio32 reserved;
    __virtio64 sector;    /* 起始扇区，以 512 字节为单位 */
    __u8 status;          /* 设备写回：0 成功，非 0 为错误码 */
};
```

上面这个结构本身不含数据，数据区由描述符链里的下一条描述符指向的缓冲区承载；Guest 的 `virtio_blk` 驱动把请求转换成块层的 `bio`，或者反过来把块层请求提交到 virtqueue，多队列场景下 `blk-mq` 会为每个硬件队列分配一个 `virtqueue`，让不同 vCPU 上的请求进入不同的队列。

在 Guest 内核里，`virtio_blk` 驱动通过 `blk-mq` 注册多个硬件队列，每个队列对应一个 virtqueue，`blk_mq_map_queues()` 把 vCPU 映射到队列；这就是为什么 `queues='4'` 不只是多开四个环，还必须配合 Guest 的 `blk-mq` 队列数与中断亲和性，才能让不同 CPU 上的 I/O 真正分开走。

QEMU 侧收到块请求后，会把它交给 QEMU 的块层，由 `blk_aio_preadv()`、`blk_aio_pwritev()` 这类接口发起异步读写；宿主机这一侧的开销取决于三个参数：`cache` 决定数据是否经过宿主页缓存，`io` 决定用线程池、原生 AIO 还是 `io_uring`，镜像格式则决定是否存在 qcow2 的元数据开销。

`cache` 模式值得单独说明，因为它直接关系到「Guest 的 `fsync()` 到底承诺了什么」：`cache=writeback` 让写入先进入宿主页缓存，性能好但宿主掉电可能丢数据；`cache=none` 用 `O_DIRECT` 绕过宿主页缓存，Guest 的 flush 请求会被映射成宿主设备缓存刷写；`cache=writethrough` 每次写都同步落盘，`cache=unsafe` 忽略 flush，`cache=directsync` 则同时绕过缓存并等待写完成。

如果你还记得 [[Linux/文件系统与存储/03 Page Cache 与脏页回写——Linux 为什么用内存缓存磁盘|Page Cache 与脏页回写]] 里的承诺链，就会发现这里多了一层：Guest 以为自己在对一块磁盘做 `fsync`，但数据在宿主这一侧可能只到达了宿主页缓存，或者在虚拟磁盘的缓存层被吞掉；**虚拟化不会自动继承物理设备的持久性语义，缓存模式决定 Guest 的落盘承诺延伸到宿主哪一层。**

`io` 参数决定 QEMU 用哪种异步接口把请求交给宿主块层：`io=threads` 走线程池，`io=native` 用 Linux 原生异步 I/O，`io=io_uring` 用 io_uring 接口减少系统调用与线程调度开销；`io` 与 `cache` 是两个独立维度，`cache=none` 可以搭配 `io=native` 或 `io=io_uring`，也可以搭配线程池，具体要看 QEMU 版本与宿主内核支持。

与 virtio-blk 并列的是 virtio-scsi。virtio-blk 把块请求直接提交给一个专用设备，路径短、语义简单；virtio-scsi 则是把一整套 SCSI 控制器协议半虚拟化，Guest 看到一个 SCSI HBA，挂着若干 LUN，请求要经过 SCSI 命令的封装与解析，但换来的是更完整的设备模型、更多的设备数量、热插拔与 SCSI 持久预留等能力。

| 维度 | virtio-blk | virtio-scsi |
| :--- | :--- | :--- |
| 请求模型 | 直接块请求，路径短 | SCSI 命令经 HBA 转发 |
| 设备数量 | 每块盘一个设备，数量受 PCI 槽位限制 | 一个控制器可挂多个 target/LUN |
| 热插拔与高级语义 | 基础热插拔 | 更完整的 SCSI 热插拔与持久预留 |
| 性能特征 | 单盘路径开销低 | 命令解析多一层，但适合大量盘 |
| 典型场景 | 数据库盘、系统盘 | 需要多盘或 SCSI 语义的业务 |

上面这张表把两种块设备的取舍压缩成了几个维度，需要注意的是性能对比不能脱离队列配置：virtio-blk 在单盘高 IOPS 场景里路径更短，但 virtio-scsi 在多盘、热插拔与 SCSI 语义需求下更合适，选型时先看业务需要哪些语义，再看队列数与中断分布是否配套。

如果你需要把 SCSI 语义完整地带进虚机，除了 virtio-scsi 前端，还可以看 vhost-scsi：它把 SCSI target 的处理放进内核的 vhost 模块，后端直接对接内核 target 子系统，适合需要把宿主上的 LUN 或者存储目标暴露给 Guest 的场景，代价是配置链路更长、与普通 virtio-scsi 的迁移与运维约束也不同。

网卡的情况比块设备更复杂，因为 virtio-net 同时承担发送、接收与控制三类队列：每个收发队列对包含一个发送 virtqueue 与一个接收 virtqueue，另外还有一个控制队列用来下发 RSS、MAC 表、VLAN 等配置；`mq=on` 打开多队列，`queues` 指定队列对数量，`vectors` 给出 MSI-X 向量数。

在 libvirt 的 XML 里，网卡与磁盘的队列和缓存配置都集中在 `<driver>` 子元素上，这也是现场排查时最先要看的地方。

```xml
<disk type='file' device='disk'>
  <driver name='qemu' type='raw' cache='none' io='io_uring' queues='4'/>
  <target dev='vda' bus='virtio'/>
</disk>
<interface type='bridge'>
  <driver name='qemu' queues='4' tx_queue_size='1024' rx_queue_size='1024'/>
  <model type='virtio'/>
  <source bridge='br0'/>
</interface>
```

这段 XML 里，磁盘的 `queues='4'` 会变成 QEMU 的 `num-queues=4`，网卡的 `queues='4'` 会变成 `mq=on,vectors=10` 一类参数（队列对加控制队列一共需要 10 个向量），`tx_queue_size` 与 `rx_queue_size` 决定每个队列的环深度；改这些字段通常要重新定义并重启虚机，不能在 Guest 里热改。

如果 QEMU 主循环同时承担块设备的 AIO 完成处理，它就会和网络队列、设备模拟抢同一颗 CPU；把磁盘的异步 I/O 交给独立的 `iothread`（libvirt 里的 `<iothread>` 与 `<driver iothread='1'/>`），可以把块设备的完成路径从主循环里拆出去，这在多盘、高 IOPS 的虚机上往往比继续加队列更有效。

Guest 里的 `ethtool -k` 会告诉你当前开启了哪些卸载特性，`ethtool -K` 可以在运行时切换一部分开关。

```bash
$ ethtool -k eth0 | grep -E 'checksumming|segmentation|generic-receive-offload'
tx-checksumming: on
rx-checksumming: on
tcp-segmentation-offload: on
generic-receive-offload: on

$ ethtool -K eth0 tso off gro off
```

上面这段输出里的 `tx-checksumming`、`tcp-segmentation-offload` 与 `generic-receive-offload` 分别对应校验和卸载、TCP 分段卸载与接收聚合；这些特性把本来由 Guest CPU 做的计算交给虚拟网卡或宿主协议栈，能显著降低大流量场景的 Guest CPU 占用，但如果后端不支持对应的 virtio-net 特性，或者业务报文很小、聚合收益有限，盲目打开反而可能增加延迟与 CPU 开销。

卸载特性的收益有明确前提：Guest 与后端必须对 `virtio_net_hdr` 里的标志理解一致，比如 `NEEDS_CSUM` 表示校验和需要由后端补齐，`GSO` 表示这段数据还要被分段；如果后端不支持对应特性，驱动在协商阶段就不会打开它，而在 Guest 里用 `ethtool -K` 强开一个不支持的开关，通常会得到 `Operation not supported` 或者直接没有效果。

接下来我们看后端放在哪里。最原始的用户态后端就是 QEMU 自己：virtio-net 与 virtio-blk 的设备模型都实现在 QEMU 进程里，QEMU 从 eventfd 或主循环醒来，从 vring 里取请求，再调用宿主 API；这条路径的优点是实现简单、调试方便，缺点是每次 I/O 的处理都要在 QEMU 进程里发生，高吞吐时 QEMU 主循环或者 iothread 的 CPU 会成为瓶颈。

内核态的 vhost 把数据面搬进了内核。以 vhost-net 为例，QEMU 打开 `/dev/vhost-net`，通过上面那组 ioctl 把内存表、vring 地址与 eventfd 交给内核里的 `vhost_net` 模块，之后 Guest 的 kick 直接唤醒内核中的 `vhost-<pid>` 线程，vhost 线程从 vring 取包并写入对应的 `tun` 设备，由宿主协议栈继续发送；接收方向则由宿主协议栈把包写进 `tun`，vhost 取包后填进 Guest 的接收队列并注入中断。

```bash
$ lsmod | grep -E 'vhost|tun|tap'
vhost_net              40960  3
vhost                  57344  1 vhost_net
tun                    65536  1 vhost_net

$ ls -l /dev/vhost-net
crw------- 1 root root 10, 238 Dec 21 10:12 /dev/vhost-net

$ ps -eLo pid,tid,comm | grep -E 'vhost|qemu'
9123  9126 vhost-9123
9123  9124 CPU 0/KVM
```

上面这段输出说明这台宿主上加载了 `vhost_net` 与 `tun` 模块，`/dev/vhost-net` 已经被 QEMU 打开，并且存在一个名为 `vhost-9123` 的内核线程在处理这台虚机的数据面；如果你只看到 QEMU 线程在忙而看不到 `vhost-` 线程，那要么是 `vhost=off`，要么是后端形态不同，比如 vhost-user。

对于 vhost-user，宿主侧看到的不再是 `vhost-<pid>` 线程，而是独立进程里的工作线程；你可以用 `ps -eLo pid,tid,comm,pcpu` 找到那个进程，再看它的 CPU 绑核与共享内存映射（`/proc/<pid>/maps` 里的 `memfd` 或 hugetlbfs 区域），这些信息决定了数据面到底跑在哪颗核、用的内存是否本地。

vhost-user 把后端放进一个独立的用户态进程，QEMU 与后端之间通过 Unix domain socket 交换控制消息，通过共享内存（常见的是 `memfd` 或 hugetlbfs 映射）共享 Guest 内存与 vring；后端进程可以是 OVS-DPDK、VPP、SPDK 这样的用户态数据面，也可以是专门为某个设备写的守护进程。

```bash
# QEMU 侧以 vhost-user 方式接入一个网卡后端
$ qemu-system-x86_64 \
  -m 4G \
  -object memory-backend-memfd,id=mem,size=4G,share=on \
  -numa node,memdev=mem \
  -chardev socket,id=ch0,path=/var/run/vhost-user-net.sock \
  -netdev vhost-user,id=net0,chardev=ch0,queues=4 \
  -device virtio-net-pci,netdev=net0,mq=on,vectors=10
```

上面这段命令把虚机内存换成共享的 `memfd`，并通过 Unix socket 连接 vhost-user 后端；`queues=4` 与 `vectors=10` 与普通 virtio-net 一样表示四组收发队列，区别在于这些队列由独立进程里的数据面来消费，QEMU 只负责建立共享内存与传递协议消息，数据路径不再经过 QEMU。

vhost-user 的控制协议是 QEMU 与后端之间的契约：QEMU 通过 Unix socket 发送 `VHOST_USER_SET_MEM_TABLE` 告诉后端共享内存布局，再发送 `VHOST_USER_SET_VRING_ADDR`、`SET_VRING_KICK` 与 `SET_VRING_CALL` 建立每个队列；后端在暂停或迁移时用 `VHOST_USER_GET_VRING_BASE` 一类消息交还队列状态，协议版本与特性位不匹配是 vhost-user 启动失败或者队列不工作的常见原因。

vhost-user 的代价是架构复杂度：你要管理一个额外的进程，确认共享内存页的大小与后端要求一致，确认后端进程的 CPU 绑核与中断配置，确认它是否支持迁移所需的协议消息；但它把数据面从内核与 QEMU 中解放出来，适合用户态协议栈、用户态存储这类需要极低延迟与高度定制的场景。

再往下走是 vdpa（vDPA，virtio data path acceleration）。vDPA 的思路是让设备硬件直接实现 virtio 的数据路径，而控制路径仍然走标准 virtio 接口：在宿主侧，`virtio-vdpa` 驱动把硬件注册成一个 virtio 设备，让宿主可以直接使用；`vhost-vdpa` 则把一个 vDPA 设备通过 `/dev/vhost-vdpa-N` 暴露给用户态 VMM，让 QEMU 像使用 vhost 后端一样使用硬件队列。

```bash
$ vdpa mgmtdev show
vdpasim_net:
  supported_classes net

$ vdpa dev add name vdpa0 mgmtdev vdpasim_net
$ vdpa dev show
vdpa0: type network mgmtdev vdpasim_net vendor_id 0 max_vqs 2 max_vq_size 256
```

上面这段命令演示的是内核自带的 `vdpasim_net` 模拟设备，它常被用来做 vDPA 功能验证；真实环境里的 vDPA 设备可能来自支持 virtio 数据面的智能网卡，`vhost-vdpa` 与 `virtio-vdpa` 两种用法对应「给用户态 VMM 使用」与「给宿主内核使用」两条路，具体能力取决于硬件、固件与驱动。

vDPA 设备的队列是硬件资源，因此队列数量、队列深度与中断分发都受网卡与固件能力限制，软件侧能调的参数比 virtio-net 少；它的收益是把宿主机 CPU 从逐包处理里解放出来，但代价也明显：设备状态与物理位置绑定，迁移是否可行取决于硬件是否实现了对应的暂停、取队列状态与恢复能力。

把四种后端形态放在一起对照，你可以看到它们各自把数据面放在了哪里。

| 形态 | 数据面位置 | 通知路径 | 迁移能力 | 典型场景 |
| :--- | :--- | :--- | :--- | :--- |
| QEMU 用户态后端 | QEMU 进程 / iothread | VM Exit 或 eventfd 唤醒 QEMU | 好，状态都在 QEMU | 低频设备、兼容性优先 |
| vhost（内核态） | 内核模块与 vhost kthread | ioeventfd / irqfd | 好，状态可重建 | 通用高吞吐磁盘与网卡 |
| vhost-user | 独立用户态进程 | eventfd 或共享内存门铃 | 取决于后端协议 | 用户态网络与存储、DPDK |
| vDPA | 硬件设备 | 设备门铃与中断 | 取决于硬件与驱动 | 专用硬件加速、低 CPU 开销 |

这张表里最容易被忽略的是迁移这一列：vhost 与 QEMU 的 virtio 状态都可以通过标准迁移协议保存，但 vhost-user 需要后端实现相应的迁移消息，vDPA 则需要硬件与驱动支持暂停、取队列状态与恢复，**同一个 virtio 设备换一种后端，Guest 接口没变，可迁移性却可能完全不同。**

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph GUEST["Guest"]
        VD["virtio 驱动"]
        VR["vring"]
    end
    subgraph HOST["宿主机"]
        Q["QEMU 设备模型"]
        VN["vhost-net 内核模块"]
        VU["vhost-user 独立进程"]
        HW["vdpa 硬件设备"]
        BLK["块层 / 协议栈"]
        TAP["tap / 网桥"]
    end
    VD --> VR
    VR -->|"kick"| Q
    VR -->|"eventfd"| VN
    VR -->|"共享内存"| VU
    VR -->|"硬件队列"| HW
    Q --> BLK
    VN --> TAP
    VU --> TAP
    HW --> TAP

    classDef g fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef h fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class VD,VR g
    class Q,VN,VU,HW,BLK,TAP h
```

图 4 把四种后端的数据面位置画在了一张图上，如上图所示，Guest 侧永远是同一套 virtio 驱动与 vring，变化的是由谁来消费 vring 里的请求：QEMU 进程、内核模块、独立用户态进程还是硬件设备；理解这一点，你就能把「virtio 性能问题」拆成「前端队列问题」与「后端处理问题」两段，而不是笼统地怪虚拟化慢。

最后补一句版本与兼容性边界：virtio-blk 多队列在 QEMU 2.7 与 libvirt 3.8 之后才逐步可用，packed virtqueue 属于 virtio 1.1 的新特性，需要设备、Guest 驱动与后端同时支持；`io_uring` 这类宿主块层接口也依赖 QEMU 版本与内核支持，所以在老平台上照搬新配置之前，先确认 QEMU、libvirt 与内核三层的版本组合。

## 队列、缓存与现场定位：把配置项放回数据路径

讲完机制，我们回到现场。虚拟磁盘与网卡的性能问题看起来五花八门，但真正能调的旋钮其实只有几组：设备类型是不是半虚拟化、队列数量与深度配了多少、中断与线程落在哪些核上、后端放在用户态还是内核态或硬件、缓存模式与块层接口是否匹配。

先看队列数量。队列本质上是并行通道，队列数少于并发提交的 vCPU 数时，请求会在队列锁与共享索引上排队；队列数多于 vCPU 数时，多出来的队列未必能带来收益，反而会增加中断向量与线程调度的开销；比较稳妥的起点是让网卡的队列对数量与 Guest 的 vCPU 数一致，块设备则按 I/O 并发度与 `blk-mq` 的映射来决定。

网卡的向量数还有一个简单算法：virtio-net 的每个队列对需要两个向量，再加上配置向量与控制队列向量，所以 `queues='4'` 通常对应 `vectors=10`；MSI-X 表项数量由设备能力决定，向量申请得不够，多个队列就会共享同一个中断，并行度也就无从谈起。

再看队列深度。对 virtio-net 来说，`tx_queue_size` 与 `rx_queue_size` 决定每个收发环能挂多少个缓冲区，深度太浅会让高并发下的请求被「队列满」挡住，深度太深会增加内存占用并放大排队延迟；对块设备来说，Guest 块层的 `nr_requests`、`blk-mq` 的调度器与 virtio 队列深度是三层不同的排队点，调优时要先确认瓶颈在 Guest 块层还是共享内存环。

队列深度的上限由设备报告、由驱动协商，规范里队列大小是 16 位字段，但常见设备与驱动的实际取值通常落在 256 到 1024 之间；`ethtool -g` 只能读到当前值，想改环深度通常要在 QEMU/libvirt 侧设置 `tx_queue_size`、`rx_queue_size` 后重启虚机，而不是在 Guest 里跑一条命令。

中断分布是多队列最容易翻车的地方。你可以在 Guest 里用 `/proc/interrupts` 看每个 MSI-X 向量落在哪颗 CPU，在宿主里用 `/proc/irq/<irq>/smp_affinity_list` 或 `irqbalance` 的配置把中断与 vCPU、QEMU 线程、vhost 线程对齐；如果所有队列的中断都落在一颗核上，那么即使 `ethtool -l` 显示有 8 个队列，实际处理仍然是串行的。

```bash
# Guest 内部：查看网卡队列与环深度
$ ethtool -l eth0
$ ethtool -g eth0

# Guest 内部：查看块设备队列与请求状态
$ cat /sys/block/vda/queue/nr_requests
$ cat /sys/block/vda/stat

# 宿主侧：查看每个队列中断的亲和性
$ cat /proc/irq/45/smp_affinity_list
$ cat /proc/interrupts | grep -i virtio
```

上面这组命令分别回答三个问题：队列数是否协商成功、环深度与块层请求上限是多少、中断到底落在哪些核上；排查时先确认这三个数字，再去看吞吐与延迟，比一上来就调 `cache` 或换后端要可靠得多。

宿主侧的观测重点则取决于后端形态。QEMU 用户态后端要看 QEMU 主循环与 iothread 的 CPU；vhost 后端要看 `vhost-<pid>` 线程与 `ksoftirqd`；vhost-user 要看独立进程的 CPU 与绑核；vDPA 则要看硬件队列统计与驱动中断，同时别忘了对照 Guest 内的 `iostat`、`ethtool -S` 与 `virsh domblkstat`、`virsh domifstat`。

如果 QEMU 使用了 `iothread`，别忘了看对应线程而不是主线程；libvirt 可以用 `virsh iothreadadd`、`virsh iothreadpin` 与 `virsh emulatorpin` 把块设备线程和模拟器线程绑到指定核上，绑核效果要看 `ps -T` 与 `/proc/interrupts` 的双重变化，而不是只看配置有没有写对。

```bash
# 宿主侧：QEMU 线程与 vhost 线程
$ ps -T -p $(pgrep -f qemu-system-x86_64) -o tid,comm,pcpu

# 宿主侧：虚机的块设备与网卡统计
$ virsh domblkstat vm01 vda
$ virsh domifstat vm01 vnet0

# 内核侧：KVM 退出原因统计（需要 debugfs 与 root）
$ perf kvm stat live --pid=$(pgrep -f qemu-system-x86_64)
```

上面这段命令把宿主的三个观察面凑齐了：`ps -T` 告诉你 CPU 花在哪个线程，`virsh domblkstat` 与 `domifstat` 给出设备级的累计计数，`perf kvm stat live` 则能按退出原因统计 KVM 的 VM Exit，如果退出大量来自 PIO/MMIO 而不是中断窗口，就说明还有设备或配置没有走到半虚拟化的快路径上。

我们来看一个最常见的现场例子。一台 8 vCPU 的虚机跑高吞吐网络业务，`virsh dumpxml` 里配了 `queues='4'`，Guest 内 `ethtool -l` 也显示 `Combined: 4`，但业务吞吐只有同规格物理机的一半；进一步看 `ethtool -S`，`rx_queue_0_packets` 占了九成以上，宿主侧 `/proc/interrupts` 显示四个队列的 MSI-X 中断全落在 CPU 0，`ps -T` 里 vhost 线程也只在 CPU 0 上跑。

这个例子的根因不在设备类型，也不在队列数量，而在中断与线程的落位：队列虽然建了四个，但所有中断与 vhost 处理都被挤到同一颗核上，Guest 的其他 vCPU 提交请求后还要跨核等 CPU 0 处理完成；把每个队列的中断按 `smp_affinity_list` 分散到不同核、把 vhost 线程与 QEMU 线程绑到对应的 NUMA 节点上之后，队列统计变得均匀，吞吐也回到了预期。

多队列网络还有一类常见偏差出在 Guest 侧的包分发上：即使队列数够、中断也分散了，如果发送路径只从一个队列发出，或者接收方向的流表与 RPS 配置把流量都引导到同一个队列，`ethtool -S` 的队列计数仍然会显示严重不均；排查时要同时看 `ethtool -S`、`/proc/interrupts` 与 Guest 内的 `/sys/class/net/eth0/queues/` 统计，确认瓶颈到底是队列不够还是流量没有散开。

第二个常见例子发生在写入路径上。一个数据库虚机为了追求写吞吐把磁盘设成 `cache=writeback`，压测时 IOPS 很漂亮，但宿主掉电测试之后发现最近一批已提交的事务丢了；原因不是数据库没调 `fsync`，而是 Guest 的 flush 请求在 `cache=writeback` 下只到宿主页缓存，宿主掉电时这批数据还在内存里。

把 `cache` 改成 `none` 并配合 `io=io_uring` 或 `writethrough` 之后，写延迟会上升，但持久性承诺与物理盘对齐；如果业务既想要吞吐又想要可控的持久性，正确的做法是把 `cache=none` 与 Guest 内的分组提交、`fdatasync` 组合起来用，而不是指望虚拟磁盘替你把两层缓存一起兜住。关于 `O_DIRECT` 的边界与对齐要求，我在 [[Linux/文件系统与存储/09 应用级 IO 接口选型——Buffered、Direct、mmap 与 io_uring|应用级 IO 接口选型]] 那一篇里拆得更细，这里只要记住：**虚拟磁盘的缓存模式决定的是 Guest 与宿主之间那层承诺，而不是存储栈的全部承诺。**

如果镜像用的是 qcow2，除了缓存模式，还要留意 `discard` 与 `detect-zeroes` 这类参数：`discard='unmap'` 让 Guest 的 `fstrim` 或文件删除能把空闲块还给宿主，`detect-zeroes='unmap'` 让全零写变成 unmap 操作；这些能力对精简置备的镜像有意义，但它们会引入额外的元数据更新，在写密集场景里需要实测代价。

第三个常见例子是吞吐上限卡在单队列。虚机有 16 个 vCPU，业务并发很高，但 `virsh dumpxml` 里的磁盘与网卡都只有 `queues='1'`，Guest 里的 `iostat` 与 `ethtool -S` 显示请求都挤在 `queue 0` 上；把队列数改到与业务并发匹配后，吞吐提升的同时，CPU 核之间的请求分布也变得更均匀，但这一步要记得同时检查中断向量数量与 `vectors` 配置，否则队列建了却没有对应的中断分散。

`io=io_uring` 与 `io=native` 的选择同样要看宿主与 Guest 的负载特征：io_uring 减少了系统调用与线程池上下文切换，适合高 IOPS、低延迟的块设备，线程池实现更老但兼容性更好；把它们当成「越新越快」的开关，往往会掩盖真正的问题，比如 Guest 块层排队或者宿主设备本身饱和。

第四个例子是 QEMU 用户态后端的瓶颈。虚机的网卡没有开启 `vhost`，`ps -T` 显示 QEMU 主循环线程 CPU 接近 100%，而 `vhost-` 线程不存在；在确认宿主内核支持 `vhost_net`、tap 设备与内存表都配置正确之后，把网卡后端切到 `vhost=on`，Guest 与 QEMU 之间的 kick 与中断不再需要唤醒用户态进程，同吞吐下的 CPU 占用明显下降。

把这些排查路径收成一张决策图，就得到下面的样子。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["虚机磁盘或网卡吞吐低、延迟高"] --> B{"设备是否半虚拟化？"}
    B -->|"否"| B1["改用 virtio-blk / virtio-net"]
    B -->|"是"| C{"队列数与中断是否分散？"}
    C -->|"单队列或中断集中"| C1["按 vCPU 配队列并分散亲和性"]
    C -->|"分布正常"| D{"宿主 CPU 花在 QEMU 还是 vhost？"}
    D -->|"QEMU 线程高"| D1["启用 vhost 或 vhost-user 后端"]
    D -->|"vhost 线程高"| E{"下游块层或协议栈是否饱和？"}
    E -->|"是"| E1["查设备延迟、缓存模式与存储后端"]
    E -->|"否"| F["检查 Guest 协议栈、块层与业务并发"]
    D -->|"独立进程高"| D2["检查 vhost-user 绑核与共享内存"]

    classDef q fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef a fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class A,B,C,D,E q
    class B1,C1,D1,D2,E1,F a
```

图 5 把配置层与后端层的排查顺序串了起来，如上图所示，先确认设备类型，再看队列与中断分布，然后区分宿主 CPU 是花在 QEMU 还是 vhost，最后才把问题交给下游存储或协议栈；这个顺序之所以重要，是因为前两步改动小、验证快，而换后端、改缓存模式或调整存储后端都会带来运维与持久性上的连锁影响。

最后提醒两个容易混淆的数值口径。Guest 内 `iostat`、`ethtool -S` 看到的是 Guest 视角的请求与队列计数，宿主侧 `virsh domblkstat`、`domifstat` 与 `/proc/interrupts` 看到的是宿主视角的完成与中断计数，两者在队列映射、重试与合并上并不一一对应；做基准测试时，要用同一时间窗口、同一队列粒度去对照两侧，才能判断差距是出在 Guest 前端、宿主后端还是下游设备。

用 `fio` 在 Guest 里压磁盘时，`iodepth` 与 `numjobs` 决定提交到共享内存环的并发量，如果 `iodepth` 远大于队列深度，测出来的主要是排队延迟，如果 `numjobs` 远大于 vCPU 数，测出来的又包含了调度竞争。比较可靠的做法是固定 vCPU、队列数与中断亲和性，只改一个变量，同时记录 Guest 与宿主的吞吐、延迟分布与 CPU 占用。

```bash
# Guest 内部：固定 iodepth 与 direct IO，观察队列与延迟
$ fio --name=randread --filename=/dev/vda --bs=4k --rw=randread \
      --ioengine=libaio --direct=1 --iodepth=32 --numjobs=1 \
      --runtime=60 --time_based --group_reporting
$ iostat -x 1 5 /dev/vda
```

上面这段命令用 `direct=1` 绕过 Guest 页缓存，用 `iodepth=32` 固定并发深度，再配合 `iostat -x` 观察设备的 `aqu-sz`、`r_await` 与队列利用率；如果你同时想看宿主侧的真实设备延迟，就应该在宿主上跑另一份 `iostat -x`，并把两端的时间窗口对齐。

要把 VM Exit 归因到具体的设备路径，可以把 KVM 的退出原因做成时间线：`perf kvm stat live` 按退出类型给出统计，`trace-cmd` 或 `bpftrace` 挂在 `kvm:kvm_exit` 上记录虚拟地址与长度，再对照 virtio 设备的 MMIO 区间，就能判断哪些退出来自设备寄存器、哪些来自通知 doorbell。

版本、硬件与安全边界也要写进运维手册：virtio 的 packed 队列、event index、IOMMU 访问模式都有各自的支持位，vhost-user 与 vDPA 的迁移能力取决于后端与硬件实现，SR-IOV 直通设备通常不具备迁移能力；vhost-user 的 Unix socket 权限、共享内存的访问控制与后端进程的隔离直接影响主机安全面，Guest 能写入共享内存，就意味着后端必须对 vring 内容做严格校验，这也是为什么内核态 vhost 与 vhost-user 后端都在描述符解析上做了大量边界检查。

还有一条容易被忽略的边界是 NUMA 与内存本地性。Guest 的内存如果跨 NUMA 节点分配，virtio 队列的描述符与数据缓冲区也可能落在远端节点，vhost 线程访问这些内存时就要跨节点走 UPI 或 Infinity Fabric；把虚机内存、vCPU、队列中断与 vhost 线程放到同一个 NUMA 节点上，往往比单纯增加队列数更能改善尾延迟，这一条与 [[Linux/KVM虚拟化与沙箱/02 vCPU 调度与超分——运行队列、Steal Time、绑核和资源竞争|vCPU 调度与超分]] 里的绑核思路是一致的。

vhost-user 与 vDPA 场景还要多查一层内存后端：共享内存如果用 `memfd` 或 hugetlbfs，页大小、预分配方式与 NUMA 绑定都会影响后端访问 vring 的成本；把 `memory-backend-memfd` 的 `hugetlb` 与 `numa` 节点配置和后端进程的绑核一起核对，才能避免「队列配对了，数据却跨节点搬」的隐形开销。

走到这里，虚拟 I/O 的整条链路已经串起来了：Guest 驱动把请求写进 vring，通知经过 ioeventfd 或 doorbell 到达后端，后端根据设备类型把请求交给块层或协议栈，完成后通过 irqfd 注入 MSI-X 中断，Guest 回收描述符并唤醒等待的进程；队列数量、深度、抑制、缓存模式与后端位置，分别对应这条链路上的不同段落。

## 总结

在今天这篇文章中，我为你详细讲解了 virtio 的 vring 结构、通知与中断机制、virtio-blk 与 virtio-net 等设备类型，以及 QEMU 用户态、vhost、vhost-user 与 vDPA 四种后端形态。我们从全模拟设备的 VM Exit 开销出发，理解了半虚拟化为什么要把请求放进共享内存，随后拆开了描述符表、可用环、已用环与索引握手，说明了描述符链、间接描述符、packed 队列与内存屏障各自解决什么问题；接着沿着 kick、ioeventfd、irqfd 与 event index 走完了通知与抑制的路径，又对比了块设备与网卡的队列组织、缓存模式、卸载特性与后端位置，最后用五张排查路径把配置项放回了数据路径。我们还把队列数量、队列深度、中断亲和性、缓存模式与后端形态逐一对到了现场症状上，并说明了 vhost-user 的共享内存、vDPA 的硬件限制以及直通设备在迁移上的边界。

**虚拟 I/O 的性能上限，取决于请求在 Guest 前端、vring 通知、后端处理与宿主设备四段里的最慢一段。** 队列与中断解决并行度，通知抑制解决通知开销，后端形态解决数据面由谁处理，缓存模式解决持久性承诺，它们各自交换的东西不同，只有先把瓶颈定位到具体一段，调整才有意义。

在下一篇文章中，我们会把这些设备路径与内存状态放进一次正在运行的热迁移里，沿着 [[Linux/KVM虚拟化与沙箱/05 热迁移性能——脏页速率、收敛、CPU 兼容性与中断时间|热迁移性能]] 这条线，看看脏页速率、迁移带宽、CPU 兼容性与停机窗口如何共同决定一次迁移能不能收敛、业务会停顿多久。

## 参考资料

1. OASIS, *Virtual I/O Device (VIRTIO) Version 1.2*: https://docs.oasis-open.org/virtio/virtio/v1.2/virtio-v1.2.html
2. QEMU Documentation, *Device Emulation*: https://www.qemu.org/docs/master/system/device-emulation.html
3. QEMU Documentation, *Vhost-user Protocol*: https://www.qemu.org/docs/master/interop/vhost-user.html
4. libvirt, *Domain XML format* (`driver`, `queues`, `tx_queue_size`, `rx_queue_size`): https://libvirt.org/formatdomain.html
5. Linux Kernel Documentation, *KVM*: https://docs.kernel.org/virt/kvm/index.html
6. Linux Kernel 源码, `drivers/virtio/`、`drivers/vhost/`、`include/uapi/linux/virtio_ring.h`: https://github.com/torvalds/linux/tree/master/drivers/vhost
7. Linux Kernel 源码, `tools/perf/Documentation/perf-kvm.txt`: https://github.com/torvalds/linux/blob/master/tools/perf/Documentation/perf-kvm.txt
8. Rusty Russell, *Virtio: An I/O virtualization framework for Linux*, LWN.net, 2008: https://lwn.net/Articles/265600/
