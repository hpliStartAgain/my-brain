---
title: "03 虚拟机内存——NUMA、HugePages、Balloon 与宿主机内存压力"
date: 2026-12-21
tags: [Linux, KVM, 虚拟化, 内存管理, 性能优化]
keywords: [内存虚拟化, EPT, NPT, 影子页表, GVA, GPA, HPA, NUMA, vNUMA, HugePages, THP, Balloon, free page reporting, KSM, swap, OOM, memory pressure]
aliases: [虚拟机内存, 虚机内存管理, NUMA、HugePages 与 Balloon, 宿主机内存压力]
---

# 03 虚拟机内存——NUMA、HugePages、Balloon 与宿主机内存压力

**摘要：**

在上一篇文章里，我们沿着 vCPU 线程、运行队列与 Steal Time，把虚机 CPU 时间的来源拆开看了一遍，结论是 Guest 调度器与宿主机调度器是两层互不知情的调度；今天这篇文章把视角转到内存，因为虚机内存比 CPU 多了一层地址翻译、几种统计口径和三条回收路径。你在 Guest 里看到 16 GiB 内存，宿主上的 QEMU 进程却可能显示 17 GiB、12 GiB 或者更少，这种差异来自 GPA 到 HPA 的映射、懒分配、大页预留、KSM 合并与气球回收；更重要的是，Guest 以为的物理地址只是宿主进程里的一段匿名内存，宿主可以在 Guest 不知情的情况下把它换出、丢弃或者合并。本文会从三层地址与 EPT、NPT 讲起，经过 NUMA 落位、内存后端、HugePages 与 THP，再到 virtio-balloon、free page reporting 与 KSM，最后落到宿主机内存压力、Swap 与 OOM 如何穿过虚拟化边界传导进虚机，并用 `virsh dommemstat`、`numastat -p`、`/proc/pressure/memory` 这些入口把两侧的账对齐。读完之后，你应当能够回答两个问题：虚机内存访问的成本由哪些层决定，以及宿主机内存紧张时应该先看哪本账。

## 三层地址与 EPT/NPT：Guest 以为的物理内存是什么

在上一篇文章中，我为你详细讲解了 [[Linux/KVM虚拟化与沙箱/02 vCPU 调度与超分——运行队列、Steal Time、绑核和资源竞争|vCPU 调度与超分]]，那里的结论是虚机的 CPU 时间由宿主机调度器按 vCPU 线程分配；而支撑这些执行与设备路径的 KVM、QEMU 与 libvirt 分工，我在 [[Linux/KVM虚拟化与沙箱/01 一台虚拟机如何运行——KVM、QEMU 与 libvirt 的职责与调用关系|一台虚拟机如何运行]] 那一篇里已经拆过；今天要从另一个方向进入虚拟化：Guest 里的每一个内存访问，究竟怎样落到宿主机真正的物理内存条上，以及为什么 Guest 内存大小与宿主 QEMU 进程占用经常对不上。

如果把虚机内存只当成一块从宿主搬过去的连续内存，你会很难解释大页、NUMA、气球、KSM 以及宿主 Swap 为什么会以各自不同的方式影响虚机；要讲清这些机制，得先回到最底层的那张地址映射表，也就是 GVA、GPA 与 HPA 这三层地址之间的关系。

Guest 内部进程看到的地址叫 GVA（Guest Virtual Address，客户机虚拟地址），它经过 Guest 页表映射到 GPA（Guest Physical Address，客户机物理地址）；GPA 并不是真正的内存条地址，它只是虚机以为的物理地址空间，要再经过虚拟化层的第二级页表映射到 HPA（Host Physical Address，宿主机物理地址），才算真正落到内存上。

在 Guest 内部，页表基址寄存器 CR3 指向的是 Guest 自己的页表，Guest 内核以为自己把 GVA 映射到了物理地址，实际上它填进页表项的是 GPA；在 Intel 平台上，虚拟机控制结构 VMCS 里的 EPTP 指向 EPT（Extended Page Tables，扩展页表），AMD 平台上对应的机制是 NPT（Nested Page Tables，嵌套页表），它们负责把 GPA 翻译成 HPA。

于是一次最普通的内存访问在虚机里要经过两级翻译：处理器先按 Guest 页表把 GVA 翻成 GPA，再把 GPA 按 EPT 或 NPT 翻成 HPA；更麻烦的是，Guest 页表本身也存放在 Guest 的 GPA 空间里，所以遍历 Guest 页表的每一步都要再经过一次 EPT 翻译，两级页表的开销会相乘而不是相加。

把这个过程按最坏情况算一遍，4 级 Guest 页表要走 4 次访存，每次访存都要用 4 级 EPT 把 Guest 页表项所在的 GPA 翻成 HPA，最后访问目标数据时还要再做一次 4 级 EPT 翻译，合计接近 20 次内存访问；如果 Guest 启用了 5 级页表，最坏情况还会更多，这就是为什么虚机在 TLB 命中率下降时的延迟惩罚比物理机更明显。

为了少走这些页表遍历，硬件提供了 TLB（Translation Lookaside Buffer，地址翻译缓存），Guest 的 GVA 到 HPA 翻译、以及 EPT 的 GPA 到 HPA 翻译都会尽量缓存起来；Intel 的 VPID 与 AMD 的 ASID 让 TLB 条目带上虚拟处理器或地址空间标识，避免每次 VM Entry 与 VM Exit 都清空整个 TLB。

你可以先在宿主机上确认硬件与内核是否开启了二级页表支持，Intel 平台看 `vmx` 与 `ept` 标志以及 KVM 的 `ept` 模块参数，AMD 平台看 `svm` 标志与 NPT 支持，然后结合 `dmesg` 看 KVM 初始化时报告的特性。

```bash
$ lscpu | grep -o -E 'vmx|svm|ept|npt' | sort -u
ept
vmx

$ cat /sys/module/kvm_intel/parameters/ept
Y

$ dmesg | grep -i -E 'kvm|ept|npt' | head -5
[    2.418220] kvm: VMX enabled, EPT enabled
[    2.418233] kvm: VT-d detected, IOMMU enabled
```

上面输出里的 `vmx`、`ept` 与 `Y` 说明当前宿主机启用了 Intel VT-x 和 EPT 二级页表；如果某些老硬件或内核参数关掉了 EPT，KVM 会退回到软件影子页表，那个路径的 VM Exit 次数和 TLB 维护成本会高得多。

影子页表（shadow page table）是早期软件虚拟化的做法，KVM 为 Guest 维护一份可以直接被物理 MMU 使用的页表，把 Guest 页表中的 GVA 到 GPA 直接合成为 GVA 到 HPA；当 Guest 修改自己的页表时，KVM 必须通过写保护触发 VM Exit，再同步影子页表并刷新 TLB，Guest 页表操作越频繁，退出与同步的开销越大。

EPT 与 NPT 把这一步交给硬件之后，Guest 写自己的页表不再需要逐次退出，只有遇到页表里没有映射的 GPA 时才触发 EPT violation，由 KVM 决定这一页应该映射到哪个 HPA；如果这个 GPA 落在真实 RAM 上，KVM 会建立映射并返回 Guest 继续执行，如果它落在设备 MMIO 区间，KVM 会把退出交给 QEMU 设备模型处理。

一次 EPT violation 的处理并不总是简单建映射。如果对应 GPA 的宿主页已经被换出或者还没分配，KVM 需要让宿主内核先处理缺页，某些场景下还会把 vCPU 切到异步缺页路径，让 Guest 先运行其他任务，等宿主页就绪再把映射补上。

EPT 的映射粒度也分层次。KVM 会优先尝试建立 2 MiB 或 1 GiB 的大页映射，只有在 GPA 对齐、宿主页连续等条件不满足时才退回 4 KiB 映射，这个决定发生在缺页处理路径上，而不是由 Guest 的页表大小单独决定。

Guest 的物理内存空间在 KVM 里由内存槽（memory slot）描述，QEMU 在用户态分配好一块内存缓冲区，再通过 `KVM_SET_USER_MEMORY_REGION` 把一段 GPA 区间映射到这段用户态虚拟地址；KVM 据此知道哪些 GPA 属于 RAM、哪些属于空洞，并用这些信息建立 EPT 映射。

```c
/* 简化示意：把 QEMU 的一段内存注册为 Guest 的物理内存 */
struct kvm_userspace_memory_region slot = {
    .slot             = 0,
    .guest_phys_addr  = 0,
    .memory_size      = 16ULL << 30,       /* 16 GiB */
    .userspace_addr   = (unsigned long)ram,
};
ioctl(vm_fd, KVM_SET_USER_MEMORY_REGION, &slot);
```

上面这几行代码里，`userspace_addr` 是 QEMU 进程里那段内存的宿主机虚拟地址（HVA），`guest_phys_addr` 是 Guest 看到的 GPA 起点，`memory_size` 是这段映射的长度；QEMU 后续用 `mmap`、`memfd` 或 hugetlbfs 管理这段缓冲区的后端，决定了宿主页面何时分配、是否连续、能否被回收。

QEMU 的内存后端有几种常见形态：默认的匿名私有映射在第一次访问时按需分配物理页，适合普通虚机；`memfd` 通过共享内存文件描述符分配，便于 vhost-user、热迁移或与外部进程共享；hugetlbfs 文件映射配合显式大页，能保证宿主侧以 2 MiB 或 1 GiB 页分配；文件映射则让虚机内存直接落到某个宿主文件上，便于快照或持久内存场景。

不管选哪种后端，Guest 看到的都是一段从 0 开始编号的 GPA 空间，它并不知道宿主上有多少其他虚机、自己的页落在哪个 NUMA 节点、或者这段内存是否已经被宿主换出；所以后面讲的所有内存性能问题，本质上都要回到「GPA 到 HPA 的映射由谁建立、建立得多大、什么时候撤销」这条主线上。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["Guest 进程访问 GVA"] --> B["Guest 页表<br/>CR3 指向 GPA 中的页表"]
    B -->|"GVA 翻译为 GPA"| C["GPA<br/>Guest 物理地址"]
    C -->|"EPT 或 NPT"| D["HPA<br/>宿主机物理地址"]
    C -->|"MMIO 区间"| E["VM Exit 交给 QEMU"]
    A -.-> T1["TLB：缓存 GVA 到 HPA"]
    C -.-> T2["EPT TLB：缓存 GPA 到 HPA"]

    classDef guest fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef host fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef exit fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    class A,B,C guest
    class D,T1,T2 host
    class E exit
```

图 1 把 GVA、GPA、HPA 以及两级翻译缓存放在一条路径上，如上图所示，Guest 的一次访问要经过 Guest 页表与 EPT 两道翻译，遇到 MMIO 还会退出到 QEMU，而 TLB 与 EPT TLB 缓存了中间结果。

**Guest 的 GPA 只是第二层虚拟地址，真正的 HPA 由 EPT 或 NPT 决定。**

这里需要交代一个版本与拓扑边界：在嵌套虚拟化场景里，L1 hypervisor 自己也会维护一层 EPT，把 L2 Guest 的 GPA 先翻译到 L1 的 GPA，再由 L0 的 EPT 翻译到 HPA，页表遍历的最坏访存次数会进一步膨胀；另外，老硬件或关闭了 EPT 的系统会退化到影子页表，性能特征与开启 EPT 的机器完全不同，做迁移或性能对比前要确认两端的 CPU 特性一致。

## 内存口径、内存后端与 NUMA 落位

讲完地址翻译，我们再来看一个日常最容易混的地方：虚机内存到底有多少；同一台虚机，在 Guest 的 `free`、libvirt 的 `dommemstat`、宿主的 `ps` 与 `numastat` 里会给出好几个不同的数字，如果不先对齐口径，后面的判断很容易建立在错误的数字上。

至少要把四种口径分开：配置内存是虚机 XML 里声明的上限，当前内存是气球调整之后实际分配给虚机的量，Guest 已用内存是 Guest 内核自己统计的分配量，宿主机占用是 QEMU 进程在宿主上实际吃掉的物理内存；四者之间既不是简单的相等关系，也不能互相替代。

| 口径 | 观测入口 | 含义 | 常见偏差来源 |
| :--- | :--- | :--- | :--- |
| 配置内存 | `virsh dominfo`、`virsh dumpxml` | 虚机声明的内存上限 | 实际可能因气球小于配置 |
| 当前内存 | `virsh dommemstat` 的 `actual` | 当前分给虚机的内存量 | 气球充放会改变 |
| Guest 已用 | Guest 内 `free -h`、`/proc/meminfo` | Guest 内核算到的使用量 | 内核预留、缓存口径不同 |
| 宿主机占用 | 宿主 `ps`、`smaps_rollup`、`numastat` | QEMU 进程实际占用的 HPA | 懒分配、大页、KSM、设备开销 |

这张表最值得记住的是最后一列：宿主机占用可能小于配置内存，因为 Guest 还没触碰那些页，或者 KSM 把相同页合并了；也可能大于配置内存，因为 QEMU 的设备模型、页表、缓冲区和进程自身都要占内存，所以拿 `ps` 的 RSS 直接当成「虚机用了多少」往往会得出错误结论。

```bash
$ virsh dominfo vm01 | grep -E 'Max memory|Used memory'
Max memory:     16777216 KiB
Used memory:    16777216 KiB

$ virsh dommemstat vm01
actual            16777216
swap_in                  0
swap_out                 0
major_fault              0
minor_fault          18244
unused            14200832
available         16512000
```

上面 `dommemstat` 里的 `actual` 是当前可用内存量，`unused` 与 `available` 来自 Guest 气球驱动上报的统计，单位是 KiB；`unused` 的语义与驱动版本有关，通常表示 Guest 认为空闲的内存，而 `available` 更接近 Guest 可用内存的估算，做自动化判断前应该先用一台已知负载的虚机校准这几个字段的含义。

再往下看宿主侧，`ps -o rss` 给出的是 QEMU 进程常驻内存，`/proc/<pid>/smaps_rollup` 里的 `Rss`、`Pss`、`Private_Dirty` 能把共享页与私有页分开，`numastat -p` 则进一步给出按 NUMA 节点的分布；如果 KSM 把多台虚机的相同页合并，RSS 会把每一台虚机都算一遍，而 PSS 会按共享比例分摊，这也是比较多台虚机真实占用时更推荐 PSS 的原因。

```bash
$ ps -o pid,rss,vsz,comm -p 18432
    PID    RSS     VSZ COMMAND
  18432 17154048 17408000 qemu-system-x86

$ grep -E '^(Rss|Pss|Private_Dirty|Swap):' /proc/18432/smaps_rollup
Rss:          17154048 kB
Pss:          16320184 kB
Private_Dirty: 16184320 kB
Swap:           204800 kB
```

这段输出里 RSS 与 PSS 的差额说明这个进程有一部分页与其他进程共享，`Private_Dirty` 是 QEMU 私有的脏页，`Swap` 则说明有 200 MiB 左右的页已经被宿主换出；宿主内存紧张时，这个 `Swap` 字段和 `/proc/<pid>/smaps_rollup` 的变化，比 Guest 内部的任何数字都更早反映压力。

内存后端的配置会直接改变这些数字出现的时间与方式，libvirt 用 `<memoryBacking>` 描述大页、共享页、锁定与分配时机，`<source type='memfd'/>` 选择 memfd 后端，`<allocation mode='immediate'/>` 让 QEMU 在启动时就把整块内存触碰一遍，`<locked/>` 则阻止宿主把这些页换出。

```xml
<domain type='kvm'>
  <memory unit='GiB'>16</memory>
  <currentMemory unit='GiB'>16</currentMemory>
  <memoryBacking>
    <source type='memfd'/>
    <access mode='private'/>
    <allocation mode='immediate'/>
    <nosharepages/>
  </memoryBacking>
</domain>
```

这段配置选择 memfd 作为后端、启动时立即分配并填充全部内存、禁止 KSM 合并；`allocation mode='immediate'` 的代价是启动变慢，好处是运行中不会因为第一次触碰页面而突然触发宿主缺页，把启动阶段的耗时换成了运行阶段的确定性。

内存后端是私有还是共享，会直接影响后面的回收与迁移路径。私有匿名内存最适合配合气球与宿主回收，共享 memfd 便于 vhost-user 与跨进程共享，但在丢弃页、打洞以及热迁移时的行为更复杂，选型时要把后续机制一并考虑。

Guest 内部看到的 `MemTotal` 通常略小于配置内存，因为 Guest 内核会为内核代码、页表、预留区与设备保留一部分内存。气球充放之后这个数字还可能变化，所以对比配置与使用量时不能直接拿 `MemTotal` 当配置内存，而应该把 `dommemstat` 的 `actual` 与 Guest 的 `MemAvailable` 放在一起看。

预分配与懒分配的选择取决于虚机生命周期与业务敏感度：长期运行、对首次访问延迟敏感、宿主内存充裕的虚机适合预分配，配合大页后端使用；频繁创建销毁、追求启动速度、宿主内存紧张的虚机更适合懒分配；需要明确的是，预分配意味着「承诺即占用」，这类虚机不能再按懒分配的口径去估算超分空间。

还有一个容易混淆的区分是气球调整与内存热插拔：气球通过 Guest 驱动把 Guest 的空闲页收回宿主，改变的是当前内存，Guest 看到的 `MemTotal` 会随着充放变化；内存热插拔通过 ACPI DIMM 给虚机新增一块内存条，改变的是配置内存与 Guest 的物理地址空间，需要 Guest 内核与 udev 配合才能上线，两者方向、粒度与前提都不同。

接下来讲 NUMA 落位，宿主机多路服务器上每个 CPU 插槽接本地内存，访问本地节点的延迟低、带宽高，访问远端节点要跨互连；QEMU 默认按首次触碰时所在 CPU 的本地策略分配物理页，所以如果预分配的线程跑在节点 0，而 vCPU 实际绑在节点 1，虚机就会长期跨节点访问。

libvirt 通过 `<numatune>` 给虚机内存加一层策略，`mode='strict'` 要求所有页只能落在 `nodeset` 指定的节点，节点内存不足时虚机启动失败；`mode='preferred'` 优先使用指定节点，不足时允许回退到其他节点；`mode='interleave'` 把页交错分配到多个节点，适合追求聚合带宽的负载。

```xml
<domain type='kvm'>
  <memory unit='GiB'>64</memory>
  <vcpu placement='static'>16</vcpu>
  <numatune>
    <memory mode='strict' nodeset='0-1'/>
    <memnode cellid='0' mode='strict' nodeset='0'/>
    <memnode cellid='1' mode='strict' nodeset='1'/>
  </numatune>
  <cpu mode='host-passthrough'>
    <numa>
      <cell id='0' cpus='0-7' memory='32' unit='GiB'/>
      <cell id='1' cpus='8-15' memory='32' unit='GiB'/>
    </numa>
  </cpu>
</domain>
```

这段配置把虚机分成两个 vNUMA 节点，每个节点 8 个 vCPU 与 32 GiB 内存，并用 `<memnode>` 把两个 cell 分别严格绑定到宿主的节点 0 和节点 1；只有同时配置 `<vcpupin>` 把对应 vCPU 绑到同一节点的核上，Guest 内「本地内存」的判断才与宿主实际拓扑一致。

配置对不对，要看宿主上的实际落位而不是 XML，`numastat -p <qemu-pid>` 按节点列出 QEMU 的私有内存、共享内存、脏页与总量，`numactl --hardware` 给出节点的 CPU 与内存范围；如果发现 Private 在期望之外的节点上出现明显数值，就要检查内存策略是否生效、预分配发生在哪个线程、以及是否有热插拔的新内存落到了别的节点。

```bash
$ numactl --hardware
available: 2 nodes (0-1)
node 0 cpus: 0-23
node 0 size: 128000 MB
node 0 free: 42000 MB
node 1 cpus: 24-47
node 1 size: 128000 MB
node 1 free: 86000 MB

$ numastat -p 18432 | head -8
Per-node process memory usage (in MBs) for PID 18432 (qemu-system-x86)
                           Node 0          Node 1           Total
                 --------------- --------------- ---------------
Private              32768.00        32768.00        65536.00
```

上面输出里节点 0 与节点 1 各占 32768 MB，说明两个 vNUMA cell 的内存确实按配置分到了两个宿主节点；如果某一侧明显偏少，Guest 里看到的 32 GiB 仍然存在，但其中一部分访问会跨节点，延迟和带宽都会受影响，这种问题在 Guest 内部用 `numastat` 也未必看得出来。

对于规格较大的虚机，除了宿主侧的 `numatune`，还要显式告诉 Guest 自己的 NUMA 拓扑，也就是 vNUMA；如果不配置 vNUMA，Guest 往往只看到一个节点，Guest 调度器会把所有 vCPU 都当成访问同一块本地内存的 CPU，结果把任务与内存放到更远的组合上，跨节点访问就会悄悄增加。

**NUMA 落位决定访问距离，vNUMA 决定 Guest 能否把任务与内存放到同一个本地节点。**

内存热插拔在 NUMA 场景下还有一个额外风险：新插入的 DIMM 落在哪个节点取决于平台与热插拔策略，可能与原有内存不在同一个节点，导致虚机内存横跨两个节点；所以热插拔之后不能只看 Guest 是否识别到新内存，还要在宿主侧用 `numastat -p` 确认分布，并评估是否需要重新绑定。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["虚机 XML 声明内存"] --> B["QEMU 创建内存后端<br/>匿名、memfd 或 hugetlbfs"]
    B --> C["注册 KVM 内存槽<br/>GPA 到 HVA"]
    C --> D{"分配时机"}
    D -->|"lazy"| E["首次访问触发宿主缺页"]
    D -->|"immediate"| F["启动时全部 populate"]
    E --> G["宿主 buddy 分配物理页并建立 EPT 映射"]
    F --> G
    G --> H["按 numatune 策略落到 NUMA 节点"]
    H --> I["Guest 在本地或远端节点访问"]

    classDef host fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef guest fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    class A,I guest
    class B,C,D,E,F,G,H host
```

图 2 把从 XML 声明到物理页落位的链路串了起来，如上图所示，内存后端、分配时机与 NUMA 策略共同决定了页面何时被分配、落在哪个节点，以及 Guest 访问它时要付本地还是远端延迟。

**内存大小只是声明，性能由落位、页大小与可回收性共同决定。**

这里还要补一个版本与配置边界：`<memoryBacking>` 里的 `<source type='memfd'/>`、`<allocation mode='immediate'/>` 与 `<memnode>` 需要较新的 libvirt 与 QEMU 配合，`allocation` 的 `threads` 属性在不同版本上支持程度不同；另外，`memfd` 与 `<access mode='shared'/>` 的组合还会影响后续 vhost-user、热迁移与内存回收路径，写配置前要核对目标平台的 libvirt 版本与后端兼容性。

## HugePages 与 THP：降低翻译成本，也改变回收语义

理解了地址翻译，就能理解大页为什么在虚机场景里收益特别明显：普通页是 4 KiB，TLB 能缓存的条目数有限，虚机还要同时缓存 Guest 翻译与 EPT 翻译，同样大小的内存用大页可以减少页表项数量、缩短页表遍历层级，并让一条 TLB 项覆盖更大的地址范围。

算一笔具体的账，64 GiB 内存按 4 KiB 页切分需要约 1678 万个页，按 2 MiB 大页切分只需要 32768 个页，按 1 GiB 大页切分只需要 64 个页；仅从叶级页表项看，4 KiB 页需要约 128 MiB 内存来存放页表项，2 MiB 页只需要 256 KiB，1 GiB 页更是只有几百字节。

页表层级也会随之缩短，4 KiB 页在 4 级页表里要走到 PT 一层，2 MiB 页可以让 PD 直接作为叶节点，1 GiB 页可以让 PDPT 直接作为叶节点；在虚机里，Guest 页表与 EPT 页表都受益于这一点，所以大页降低的不只是页表内存占用，还有每一次 TLB miss 需要访问内存的次数。

显式大页（HugePages）由管理员在系统启动时或运行中通过 `vm.nr_hugepages` 预留，也可以按 NUMA 节点在 `/sys/devices/system/node/nodeN/hugepages/` 下分别预留，预留出来的页进入 hugetlbfs 池，只能被显式使用大页的进程申请；Guest 的 QEMU 内存后端只要挂到 hugetlbfs 并启用大页，就能让这段内存从宿主分配开始就是 2 MiB 或 1 GiB 的连续页。

大页与页表遍历的关系，我在 [[Linux/内存管理/07 大页内存 HugePage：TLB Miss的终极解法|大页内存 HugePage]] 那一篇里从物理机视角拆过，虚机场景只是在这条链路上多叠了一层 EPT 翻译，所以同样的 TLB 覆盖收益会被两级翻译放大。

```bash
$ grep -i huge /proc/meminfo
AnonHugePages:    204800 kB
ShmemHugePages:        0 kB
HugePages_Total:   32768
HugePages_Free:    16384
HugePages_Rsvd:      512
HugePages_Surp:        0
Hugepagesize:       2048 kB

$ cat /sys/kernel/mm/transparent_hugepage/enabled
always [madvise] never

$ lscpu | grep -o -E 'pdpe1gb' | head -1
pdpe1gb
```

上面输出里 `HugePages_Total` 是预留的大页总数，`HugePages_Free` 是还没被使用的空闲大页，`HugePages_Rsvd` 是已被预留但尚未实际映射的量，`HugePages_Surp` 是超出预留量从伙伴系统临时借来的大页；`pdpe1gb` 说明 CPU 支持 1 GiB 大页，THP 的 `enabled` 则显示当前策略处于 `[madvise]`，只对显式标记了 `MADV_HUGEPAGE` 的区域使用透明大页。

libvirt 在 domain XML 里用 `<memoryBacking><hugepages>` 指定大页大小与节点集合，启动虚机时它会检查宿主是否有足够的空闲大页，不够时直接拒绝启动而不是悄悄退回普通页；这种「失败即报错」的行为对延迟敏感业务是好事，因为可以避免虚机表面上启动成功、实际上没有用上大页。

```xml
<domain type='kvm'>
  <memory unit='GiB'>64</memory>
  <memoryBacking>
    <hugepages>
      <page size='2048' unit='KiB' nodeset='0'/>
    </hugepages>
    <locked/>
  </memoryBacking>
</domain>
```

这段配置要求 64 GiB 内存全部用节点 0 的 2 MiB 大页，并用 `<locked/>` 阻止这些页被宿主换出；代价是节点 0 必须提前预留 32768 个 2 MiB 大页，如果这些大页长期闲置，其他虚机与宿主进程就无法使用它们，而如果预留不足，虚机又会直接启动失败。

大页的收益与代价来自同一个根源，那就是连续性：2 MiB 大页需要连续的 2 MiB 物理内存，1 GiB 大页需要连续的 1 GiB 物理内存，系统运行久了会产生碎片，临时预留大页可能失败，通常要在启动时通过 `hugepages=` 内核参数预留；释放大页也不像普通页那样可以随回收器逐页摘下，显式大页不参与常规 LRU 回收与 Swap，除非显式调整预留量或者解除映射。

除了固定预留，内核还提供 `nr_overcommit_hugepages` 作为超额预留池，允许在运行时从伙伴系统临时补充大页，`HugePages_Surp` 记录的就是这部分超额分配的数量。超额池能缓解预留不足，但在内存碎片化或压力高时并不保证能拿到连续大页，所以关键业务仍然应该按峰值需求做静态预留。

Guest 内部也可以使用大页，它影响的是 Guest 页表的层级与 Guest 自己 TLB 的覆盖范围。对宿主来说，Guest 的大页仍然只是 QEMU 匿名内存里的普通页，除非宿主后端也使用了大页，否则 EPT 映射并不会因为 Guest 开了大页就自动变大，两层大页需要分别配置。

透明大页（THP，Transparent Huge Pages）走的是另一条路线，内核在缺页、`khugepaged` 后台扫描或者 `madvise` 提示时，自动尝试把连续的 4 KiB 页合并成 2 MiB 大页，不需要管理员提前预留；它的优点是使用方便、对通用负载透明，缺点是能否分配成功取决于当前内存碎片与 `defrag` 策略，合并过程本身也会消耗 CPU。

```bash
$ cat /sys/kernel/mm/transparent_hugepage/defrag
always [madvise] never

$ cat /sys/kernel/mm/transparent_hugepage/khugepaged/scan_sleep_millisecs
10000

$ grep -E 'AnonHugePages|ShmemHugePages|HugePages_Free' /proc/meminfo
AnonHugePages:    204800 kB
ShmemHugePages:        0 kB
HugePages_Free:    16384
```

上面 `defrag` 处于 `[madvise]` 表示只有显式标记的区域才允许为了大页而做内存整理，`khugepaged` 的扫描间隔是 10 秒；`AnonHugePages` 是匿名内存里已经用上 THP 的数量，`ShmemHugePages` 是共享内存里的 THP 数量，它们反映的是当前实际生效的透明大页规模，而不是配置开关。

THP 与显式大页在虚机场景里作用于两个不同的层次，Guest 内部的 THP 改变的是 Guest 页表的大页映射，让 Guest 进程访问 GVA 时少走页表层级；宿主上的 THP 改变的是 QEMU 匿名内存的物理连续性，进而影响 KVM 能否把这些页映射成 EPT 大页；两个层次相互独立，只看其中一个开关就判断「大页生效了」并不够。

KVM 能否用上 EPT 大页，取决于 Guest 物理地址是否按大页对齐、宿主虚拟地址与物理页是否连续、以及内存后端是否允许对应大小的映射；宿主内存被 THP 合并成 2 MiB 连续页之后，KVM 才有机会建立 2 MiB 的 EPT 映射，如果宿主页是碎片化的 4 KiB 页，Guest 内部即使开了 THP，EPT 这一层仍然只能按小页映射。

THP 的代价主要体现在不确定性与回收交互上：当系统碎片化时，`khugepaged` 或直接分配路径可能触发内存整理（compaction），在内存紧张时造成明显的停顿；THP 还会让内存占用看起来比实际访问量大，回收时一个大页需要被拆分或者整体处理，延迟不如普通页平滑；所以很多发行版把默认策略设为 `madvise`，让数据库与虚机按需开启，而不是全局 `always`。

显式大页与气球、free page reporting、KSM 之间也存在结构性冲突：显式大页从伙伴系统的空闲页里被预留到 hugetlbfs 池，不再作为普通匿名页参与常规回收与合并，气球驱动在 Guest 里申请的是普通页，无法把属于大页池的空间直接交回，空闲页上报也不会扫描 hugetlbfs 池；所以把显式大页、内存超分与气球回收叠在一起时，要重新计算可回收空间，不能按配置内存直接估算。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["64 GiB 内存"] --> B["4 KiB 页<br/>约 1678 万页"]
    A --> C["2 MiB 大页<br/>32768 页"]
    A --> D["1 GiB 大页<br/>64 页"]
    B --> B1["Guest 页表 4 级<br/>EPT 通常也是 4 级"]
    C --> C1["Guest 页表 3 级<br/>EPT 可用 2 MiB 大页"]
    D --> D1["Guest 页表 2 级<br/>EPT 可用 1 GiB 大页"]
    C1 --> E["TLB 覆盖更大<br/>页表项更少"]
    D1 --> E

    classDef small fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef large fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class A,B,B1 small
    class C,D,C1,D1,E large
```

图 3 把三种页大小对应的页数、页表层级与 EPT 能力放在一起，如上图所示，页越大，页表层级越短、页表项越少、TLB 覆盖范围越大，但需要的连续物理内存也越苛刻。

**大页减少的不只是页表项数量，更是每一次 TLB miss 要走过的内存访问级数。**

**大页的收益与代价同源：连续内存降低翻译成本，也压缩了回收与超分的弹性。**

还有两个边界需要记住：显式大页的预留必须在虚机启动前完成，运行中若要增加大页池通常要在内存压力小的窗口操作，而且可能失败；THP 的 `defrag` 设为 `always` 时，分配路径上的整理延迟在高峰期会放大成业务抖动，是否开启要结合业务对延迟的敏感度与内核版本行为评估，不能只看「大页越多越快」。

## Balloon、free page reporting 与 KSM：宿主机怎样把内存要回来

讲到这里，内存的分配与映射已经清楚了，但宿主机还有一个更棘手的问题：内存超分之后，当宿主可用内存下降时，它怎样才能从已经分配给虚机的内存里要回一部分，而 Guest 又不会立刻崩溃。

从宿主内核的视角看，QEMU 进程的 Guest 内存就是一段匿名内存，宿主可以像对待普通进程一样把它换出到 Swap，却不知道 Guest 内部哪些页是空闲的、哪些页是 Guest 的页缓存、哪些页是热点；Guest 页缓存在宿主看来只是匿名页里的一堆数据，宿主无法只丢弃 Guest 的缓存而不影响 Guest 的运行，所以需要 Guest 侧的配合。

virtio-balloon 就是这层配合的载体，它由 QEMU 里的 virtio-balloon 设备与 Guest 内核里的 `virtio_balloon` 驱动组成；设备配置空间里有 `num_pages` 与 `actual` 两个字段，宿主写入 `num_pages` 设定目标页数，Guest 驱动读取目标后在自己的内存里分配相应数量的页，并通过 virtqueue 把这些页的 PFN 报告给宿主。

宿主收到这些 PFN 后，会对 QEMU 内存后端里对应的宿主页执行丢弃操作，匿名私有内存通常通过 `madvise(MADV_DONTNEED)` 释放物理页，共享 memfd 则可能走 hole punch 一类路径；Guest 侧这些页被气球驱动持有，不再属于 Guest 普通分配器可用内存，Guest 看到的可用内存随之减少，这就是常说的「气球充气」。

```bash
$ virsh dommemstat vm01
actual            12582912
swap_in                  0
swap_out                 0
major_fault              0
minor_fault          24120
unused             9820000
available          9984000
```

上面输出里 `actual` 从 16 GiB 降到 12 GiB 左右，说明气球把虚机的当前内存收回了 4 GiB；`unused` 与 `available` 是 Guest 驱动上报的估算值，不同版本的驱动对这两个字段的解释略有差异，但整体趋势可以用来判断 Guest 是否还有余量接受进一步的回收。

气球充气不是没有代价的：Guest 必须真的能拿出空闲页，如果 Guest 内存使用率已经接近上限，气球驱动为了凑够目标页数会触发 Guest 自己的内存回收，把 Guest 页缓存刷掉甚至触发 Guest OOM；Guest 侧还有一个 `deflate-on-oom` 特性，允许驱动在 Guest 发生 OOM 时把气球放气，把页还给 Guest，但这个保护依赖内核与设备协商，不能当成无限兜底。

更关键的一点是，气球并不是宿主机内核在内存紧张时自动触发的机制：宿主内核的回收路径只会处理自己的页缓存、匿名页与 Swap，不会主动去写 virtio-balloon 的目标值；真正下发目标值的是平台管理组件、云平台 agent 或者运维手工执行的 `virsh setmem`、`virsh dommemstat` 这类操作，没有这层管理逻辑，宿主机压力会直接落到 Swap 与 OOM 上。

以 oVirt 的 mom 一类内存管理守护进程为例，它会结合宿主压力与 Guest 上报的内存统计，周期性地计算并下发气球目标，这正是「自动回收」在工程上真正实现的方式。理解了这一点，你就能判断一个平台的气球行为是内核能力还是管理策略，也就能在缺少管理组件时预判内存压力的真实走向。

气球的回收效果还取决于内存后端，匿名私有映射上的 `MADV_DONTNEED` 能直接释放物理页，共享 memfd 依赖后端是否支持丢弃或打洞，`locked` 与显式 hugetlbfs 大页往往不会因为普通丢弃操作就归还物理页；所以在使用大页或锁内存的虚机上配置气球，经常会出现「目标调低了、宿主内存没降多少」的现象，排查时要先看后端类型。

free page reporting 是后来加入的另一条路径，它不再要求 Guest 把页从分配器里拿出来交给宿主，而是由 Guest 内核的 `page_reporting` 框架把已经空闲的页报告给设备，QEMU 再对这些页做丢弃；Guest 的页仍然留在 Guest 的空闲链表里，Guest 可用内存不变，宿主可以在 Guest 再次使用这些页之前把物理页释放给别的进程。

免费页上报与气球的关键区别在于「谁承担压力」：气球要 Guest 真的减少可用内存，压力落在 Guest 身上，Guest 可能因此回收缓存或者 OOM；空闲页上报只回收 Guest 已经空闲的页，Guest 的可用内存不变，但 Guest 下次访问这些页时需要重新触发宿主分配，带来一次缺页成本，所以它更适合内存大、空闲多、访问有阶段性特征的虚机。

```bash
# 在 QEMU 命令行上开启空闲页上报
-device virtio-balloon-pci,free-page-reporting=on

# libvirt 对应的 memballoon 配置
<devices>
  <memballoon model='virtio' free-page-reporting='on'/>
</devices>
```

上面两段配置分别对应 QEMU 命令行与 libvirt 的 domain XML，`free-page-reporting='on'` 需要 QEMU 5.1 之后的支持以及能协商该特性的 Guest 内核；Linux 从 5.7 开始提供 `page_reporting` 与 virtio-balloon 的上报支持，老内核上这个开关不会生效，Guest 也不会主动通知宿主哪些页空闲。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    P["宿主机可用内存下降"] --> R["管理组件与内核策略"]
    R -->|"下发 balloon 目标"| B["Guest 分配页交给宿主<br/>Guest 可用内存减少"]
    R -->|"开启 free page reporting"| F["Guest 上报空闲页<br/>宿主丢弃后端页<br/>Guest 可用内存不变"]
    R -->|"KSM 扫描"| K["相同匿名页合并为只读一份<br/>写入时复制"]
    R -->|"内存回收"| S["QEMU 匿名页写入 Swap<br/>Guest 不感知但延迟升高"]
    B --> H["宿主机物理页释放"]
    F --> H
    K --> H
    S --> D["磁盘 Swap"]

    classDef pressure fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef path fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef result fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class P pressure
    class R,B,F,K,S path
    class H,D result
```

图 4 把宿主机缓解内存压力的四条路径画在一起，如上图所示，气球与空闲页上报需要 Guest 驱动配合，KSM 走页合并，Swap 走内核回收，四条路径对 Guest 可用内存与延迟的影响完全不同。

**气球要 Guest 交出可用内存，空闲页上报只回收 Guest 已经空闲的页。**

KSM（Kernel Same-page Merging，内核同页合并）是另一种提高内存利用率的手段，`ksmd` 线程扫描被标记为 `MADV_MERGEABLE` 的匿名页，把内容相同的页合并成一份只读页，多个使用者共享同一份物理页；当某个使用者要写入时触发写时复制，重新分配一份私有页，这种机制在多台虚机运行相同操作系统与相同只读数据的场景下收益明显。

```bash
$ cat /sys/kernel/mm/ksm/pages_shared
48210
$ cat /sys/kernel/mm/ksm/pages_sharing
184320
$ cat /sys/kernel/mm/ksm/pages_unshared
92104
$ cat /sys/kernel/mm/ksm/full_scans
124
$ ps -o pid,pcpu,comm -C ksmd
   PID %CPU COMMAND
   812  2.4 ksmd
```

上面 `pages_shared` 是合并后实际占用的唯一物理页数量，`pages_sharing` 是共享这些页的映射数量，两者之差乘以页大小大致就是节省的物理内存；`pages_unshared` 表示被扫描但不重复的页，`full_scans` 说明扫描轮次，`ksmd` 的 CPU 占用则告诉你这套机制的成本，收益与开销要放在一起看。

`pages_volatile` 记录的是被合并后又因为写入而拆开的页，这个数字越高，说明合并的稳定性越差、写时复制的代价越大；同时 `ksmd` 自身还要维护稳定树等元数据，所以评估 KSM 净收益时不能只看 `pages_sharing` 乘以页大小，还要把扫描 CPU、元数据内存与写时复制引起的延迟一起算进去。

KSM 的代价有三块：第一是扫描 CPU，`pages_to_scan` 与 `sleep_millisecs` 决定扫描速度，扫描越快占用的 CPU 越多；第二是写时复制，被合并的页一旦被写入就要分配新页并复制内容，写密集负载会因此产生额外缺页和延迟尖峰；第三是安全边界，多租户环境里不同虚机共享同一份只读页，可能被用于侧信道推断其他虚机的行为，所以 KSM 不应该默认在所有多租户宿主上无脑开启。

**KSM 省下的是重复内容，付出的是扫描 CPU、写时复制与安全边界。**

KSM 只处理匿名页，Guest 的页缓存、宿主文件缓存都不在它的合并范围内；它与 THP 也存在粒度冲突，THP 倾向把内存合成 2 MiB 大页，而 KSM 以 4 KiB 页为基本单位扫描与合并，两者同时开启时实际行为取决于内核版本与页面状态，需要以目标内核的文档和现场统计为准。

还有一个 NUMA 维度的参数 `merge_across_nodes`，默认允许跨节点合并相同页，能合并得更多但可能把页放到远端节点；设为 0 时只在同一个 NUMA 节点内合并，节省量会下降但访问延迟更可控；对延迟敏感的多租户宿主，选哪一种要结合节点内存余量与业务访问模式评估。

```bash
$ cat /sys/kernel/mm/ksm/run
1
$ cat /sys/kernel/mm/ksm/merge_across_nodes
1
$ cat /sys/kernel/mm/ksm/pages_to_scan
100
$ cat /sys/kernel/mm/ksm/sleep_millisecs
20
```

这四行配置分别控制 KSM 是否运行、是否跨节点合并、每轮扫描多少页以及两轮扫描之间休眠多久；如果宿主 CPU 已经被业务占满，调大 `pages_to_scan` 或调小 `sleep_millisecs` 会进一步挤占业务，反过来如果节省的内存很少而 `ksmd` 持续占 CPU，就应该评估关闭 KSM 或者限制扫描速度。

把气球、空闲页上报、KSM 与 Swap 放在一起比较，它们并不是互相替代的选项：气球适合管理组件明确知道某台虚机空闲较多、需要把内存借给其他虚机的场景；空闲页上报适合让宿主自动回收 Guest 已经空闲的页而无需改变 Guest 可用内存；KSM 适合同构虚机多、可合并页多的场景；Swap 则是内核在内存压力下对所有匿名页的兜底，代价是磁盘 I/O 与延迟。

最后要交代它们的共同边界：四者都依赖于 Guest 与宿主对「哪些页可以被回收」的共识，而 Guest 内核并不知道宿主的内存压力，只按自己的策略管理页；所以宿主侧看到的「大量空闲」可能是 Guest 的页缓存，Guest 侧看到的「内存充足」可能是宿主马上要执行 Swap，只有把两侧的口径对齐，才能判断一次内存回收会不会把业务拖慢。

## 宿主机内存压力、Swap 与 OOM：压力如何穿过虚拟化边界

当宿主机内存开始紧张时，压力会沿着一条固定的路径传导：宿主首先回收文件页缓存，然后回收匿名页并写 Swap，接着可能触发直接回收与内存整理，最后在无法回收时由 OOM killer 终止进程；对虚机来说，这条路径上的每一步都有不同的表现，而这种回收与换出的完整机制，我在 [[Linux/内存管理/04 内存回收：kswapd、LRU与直接回收的博弈|内存回收]] 和 [[Linux/内存管理/05 Swap机制：磁盘充当内存的代价与边界|Swap 机制]] 两篇里已经分别拆过。

宿主上的 QEMU 进程承载的 Guest 内存是匿名页，Guest 自己的页缓存藏在 Guest 物理内存里，宿主看不到也拆不开；所以宿主内存紧张时，它不会去问 Guest「能不能先丢掉你的页缓存」，而是把包含 Guest 页缓存在内的整块匿名页一起换出或者一起保留，Guest 内部的页缓存管理也就失去了对宿主压力的感知。

当宿主开始把 QEMU 的匿名页写入 Swap 时，Guest 内部通常看不到任何 Swap 活动，`%steal` 也不会升高，但业务延迟会随着换入换出明显抬升；这时 Guest 的 `%iowait` 可能略有变化，也可能完全没有变化，真正能说明问题的是宿主侧的 `si`、`so`、`pswpin`、`pswpout` 与 `/proc/pressure/memory`。

宿主的页缓存也会参与这场回收。虚机磁盘镜像、qcow2 元数据以及宿主上的各类文件缓存都在宿主页缓存里，内存压力初期内核会优先丢弃这些干净页，所以 `MemAvailable` 可能在一段时间内保持稳定，等到页缓存被丢得差不多、匿名页开始换出时，虚机才会突然感到延迟恶化，这段缓冲期容易让人误判压力尚远。

如果宿主开启了 zswap 一类压缩缓存，匿名页在写入 Swap 设备之前会先进入压缩内存池，回收延迟曲线与直接 Swap 不同；zswap 能减少磁盘 I/O，但压缩与解压本身要消耗 CPU，容器化或虚机密集的宿主需要同时观察 CPU、压缩池命中与 Swap 写流量，而不是只看 Swap 使用量。

```bash
$ free -h
               total        used        free      shared  buff/cache   available
Mem:           251Gi       198Gi       1.2Gi       1.0Gi        52Gi        39Gi
Swap:           16Gi       7.4Gi       8.6Gi

$ cat /proc/pressure/memory
some avg10=18.20 avg60=8.40 avg300=2.10 total=92441020
full avg10=4.10 avg60=1.80 avg300=0.40 total=18220040

$ vmstat 1 3
procs -----------memory---------- ---swap-- -----io---- -system-- ------cpu-----
 r  b   swpd   free   buff  cache   si   so    bi    bo   in    cs us sy id wa st
 3  7 7750000 1250000 12000 53200000 1024 2048  5120  1200 3000 4200 42  8 35  8  7
```

上面输出里 `Swap` 已用 7.4 GiB、`si/so` 持续有值，`/proc/pressure/memory` 的 `full avg10=4.10` 说明过去十秒里有相当比例的时间是所有可运行任务都因为等内存而停顿；`vmstat` 的 `b` 列 7 表示有任务在不可中断等待，这些信号组合起来比单看 `free` 更能说明宿主已经进入内存压力状态。

宿主机 Swap 与 Guest Swap 是两本账，Guest 自己的 Swap 是 Guest 内核把 Guest 的匿名页写到 Guest 的虚拟磁盘，宿主看到的是 QEMU 的 I/O；宿主 Swap 是宿主内核把 QEMU 的匿名页写到宿主的 Swap 设备，Guest 完全不知情；两者的排查入口、容量规划和性能影响都不同，不能因为 Guest 里 `free` 显示没有用 Swap 就认为宿主也没有用。

内存碎片与内存整理是另一类不经过 Swap 的延迟来源：宿主机上 THP 的 `khugepaged`、透明大页分配失败后的直接整理、以及显式大页预留失败，都会在内存紧张时触发 compaction，表现为 QEMU 线程短暂停顿、业务延迟尖峰，但 `si/so` 可能没有明显变化；`/proc/vmstat` 里的 `compact_stall`、`compact_fail` 与 `/proc/pressure/memory` 可以帮助识别这类问题。

再强调一次气球与压力的关系：宿主机内核并不会因为 `MemAvailable` 下降就自动去充气球，气球目标必须由管理组件或运维显式下发；如果平台没有配置这层逻辑，宿主内存压力下的回收顺序就是页缓存、匿名页 Swap、直接回收与 OOM，而不是「先气球、再 Swap、最后 OOM」；这一点在规划宿主机内存水位时非常关键，不能假设气球会自动兜底。

宿主机 OOM 是最严重的形态，Linux 的 OOM killer 以进程为单位选择牺牲者，综合 `oom_score`、`oom_score_adj` 与内存占用决定杀谁；对虚机来说，如果被选中的是 QEMU 进程，整个虚机会随着进程退出而消失，而不是只损失一个 vCPU 线程，所以宿主机 OOM 的后果往往比 Guest 内 OOM 更严重。

实际部署中通常会用 `oom_score_adj` 与 cgroup 保护关键组件，但调整 OOM 优先级只是改变牺牲顺序，并不能增加物理内存。真正降低风险的办法是给关键虚机预留不被回收的内存，或者把它们放到独立的内存资源池里，让 OOM 选择更多地落在可中断负载上。

```bash
# 查看候选进程的 OOM 分数
$ cat /proc/18432/oom_score
1842
$ cat /proc/18432/oom_score_adj
0

# 查看内核 OOM 记录
$ journalctl -k --since "2 hours ago" | grep -iE 'oom|killed process'
Dec 21 15:42:10 node-1 kernel: qemu-system-x86 invoked oom-killer: gfp_mask=0x...
Dec 21 15:42:10 node-1 kernel: oom-kill:constraint=CONSTRAINT_NONE,nodemask=...,task=qemu-system-x86,pid=18432,uid=107
Dec 21 15:42:10 node-1 kernel: Out of memory: Killed process 18432 (qemu-system-x86) total-vm:17408000kB, anon-rss:16184320kB
```

上面日志里第一行说明 OOM killer 是被 QEMU 进程自己的内存分配触发的，第三行说明最终被杀的是 18432 号 QEMU 进程；注意「触发者」与「被杀者」不一定相同，复盘时要把两者都记录下来，并且不要只盯着 Guest 里的进程，因为宿主 OOM 选中 QEMU 时 Guest 内没有任何 OOM 记录。

在 cgroup v2 环境下，把 QEMU 放进带 `memory.max` 的 cgroup 可以把内存限制与 OOM 决策收拢到容器边界，`memory.events` 会记录 `high`、`max`、`oom`、`oom_kill` 的计数，`memory.oom.group` 设为 1 时 OOM 会杀掉整个 cgroup 而不是只杀其中一个进程；对承载多台虚机的宿主或容器化虚拟化平台，这比依赖全局 OOM killer 更可控。

```bash
$ cat /sys/fs/cgroup/system.slice/qemu.slice/vm01.scope/memory.events
low 0
high 128
max 42
oom 0
oom_kill 0
$ cat /sys/fs/cgroup/system.slice/qemu.slice/vm01.scope/memory.current
13212057600
```

上面 `memory.events` 里 `high` 与 `max` 的计数说明这个 cgroup 曾多次触达内存水位并触发回收或限速，但 `oom` 与 `oom_kill` 仍为 0；`memory.current` 是当前计账量，拿它与宿主机 `MemAvailable` 对照，可以判断是单台虚机自己吃满了限额，还是整台宿主机内存不足。

把宿主内存压力分档来看，会更容易在告警与处置之间建立对应关系。

| 档位 | 主要判据 | 对 Guest 的影响 | 处置方向 |
| :--- | :--- | :--- | :--- |
| 正常 | `MemAvailable` 充足，无 Swap 活动 | 无明显影响 | 常规容量监控 |
| 气球回收 | 管理组件下发目标，`actual` 下降 | Guest 可用内存减少 | 评估回收目标与 Guest 余量 |
| 空闲页上报 | Guest 上报空闲页，宿主丢弃 | Guest 可用内存不变 | 观察缺页与延迟变化 |
| 宿主 Swap | `si/so`、`pswpin/pswpout` 上升 | Guest 延迟升高但不可见 | 降低超分、迁移、扩容 |
| 宿主 OOM | 内核 OOM 日志、进程被杀 | 整台虚机可能消失 | 立即减压、隔离、恢复 |

这张表里最容易误判的是气球与空闲页上报两档，因为它们都会让宿主 `MemAvailable` 回升，但气球减少的是 Guest 可用内存，空闲页上报回收的是 Guest 当前不用的页；判断时不能只看宿主可用内存是否回升，还要看 `dommemstat` 的 `actual` 与 Guest 内部的 `MemAvailable`，否则会把压力转移误当成压力消除。

内存压力还会与故障预留冲突：故障时被疏散的虚机需要有地方落，目标宿主不仅要留出空闲 CPU，还要留出不被气球、Swap 与 KSM 占用的干净物理内存；如果只按当前 `MemAvailable` 计算预留，故障切换时目标宿主可能一边接收虚机一边把自己的页换出，导致连锁的延迟恶化。

监控上我建议把宿主与 Guest 两侧的指标放在同一时间轴上：宿主侧至少采集 `MemAvailable`、`/proc/pressure/memory`、Swap 使用与 `si/so`、OOM 事件、每台 QEMU 的 RSS 与 PSS、`numastat -p` 以及 balloon 与 KSM 统计；Guest 侧至少采集 `MemTotal`、`MemAvailable`、Swap 使用、`%steal`、业务 P95 与 P99 延迟，并保证两侧时钟同步。

治理动作通常从三处入手：容量上降低内存超分比例、为关键虚机预留内存或迁移到余量更大的宿主；配置上关闭或收紧气球与 KSM、改用显式大页或 `locked` 内存减少宿主回收；观测上补齐内存压力与业务延迟的关联，把「宿主内存紧张」从一句模糊描述变成可以定位到虚机与进程的证据。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["Guest 延迟升高、OOM 或内存不足"] --> B{"Guest 可用内存是否下降？"}
    B -->|"是，气球目标被调小"| BL["查 dommemstat 与 virtio_balloon 驱动"]
    B -->|"否，延迟随宿主状态波动"| C{"宿主 PSI memory 与 Swap 是否升高？"}
    C -->|"是"| SW["查 QEMU 进程 Swap、vmstat si/so、pswpin/pswpout"]
    C -->|"否"| D{"QEMU 是否被宿主 OOM 杀掉？"}
    D -->|"是"| O["查 dmesg OOM、cgroup memory.events"]
    D -->|"否"| E["查 NUMA 落位、大页、EPT、Guest 内回收"]

    classDef q fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef a fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class A,B,C,D q
    class BL,SW,O,E a
```

图 5 把从 Guest 现象到宿主压力来源的判断路径串了起来，如上图所示，先用 Guest 可用内存判断是否被气球回收，再看宿主的 PSI 与 Swap 判断是否进入宿主回收，接着排除 OOM，最后才回到 NUMA、大页与 EPT 这些访问成本因素。

**宿主机回收的是 QEMU 的匿名页，Guest 看到的是自己的物理内存，两本账并不自动对齐。**

**气球不会被宿主机内核自动充放，没有管理组件下发目标值，压力只会落到 Swap 与 OOM。**

**宿主机 OOM 选中 QEMU 进程时，整个虚机随进程退出而消失，而不是只损失一个 vCPU 线程。**

版本与配置边界方面，cgroup v1 与 v2 的内存接口不同，`memory.max`、`memory.high` 与 `memory.oom.group` 只在 v2 上提供；宿主 Swap 的性能取决于存储介质与是否有 zswap 一类压缩缓存，不能把 SSD 上的 Swap 与机械盘上的 Swap 当成同一种延迟；OOM 选择受 `oom_score_adj` 与 cgroup 限制影响，生产上要在变更前核对宿主的 OOM 策略，而不是等事故发生后再看日志。

## 现场定位与治理：把四个口径、三条回收路径放回同一条时间线

回到现场，虚机内存问题看起来五花八门，但按机制归类其实只有三类：位置问题，也就是内存落在错误的 NUMA 节点或 vNUMA 拓扑与宿主不一致；成本问题，也就是地址翻译与内存回收带来的额外开销，常见于缺大页、缺 EPT 大页映射；压力问题，也就是宿主内存不足，通过 Swap、气球、KSM 或 OOM 传导进虚机。

这三类问题有一个共同点，它们都不一定表现为「Guest 里内存不够」：位置问题下 Guest 内存是足的，但访问延迟高；成本问题下 Guest 内存也是足的，但工作集一大就变慢；压力问题下 Guest 可能显示还有页缓存，但宿主的 Swap 已经很高；所以排查顺序要先排除 Guest 内部明显的内存耗尽，再向外层逐级定位。

Guest 内部的检查可以先从可用内存、Swap、NUMA 拓扑与压力指标入手，确认 Guest 自己有没有 OOM、有没有在大量换页、看到的是不是单节点拓扑，以及业务延迟是否随内存访问量变化。

```bash
# Guest 内部：内存、Swap 与 NUMA 视角
$ free -h
$ grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree|AnonHugePages|HugePages)' /proc/meminfo
$ numactl --hardware
$ cat /proc/pressure/memory
$ dmesg | grep -i -E 'oom|out of memory' | tail -5
```

上面这些命令能回答 Guest 自己是否缺内存、是否在用 Swap、是否识别到多个 NUMA 节点以及是否发生过 Guest 内 OOM；如果 Guest 内 `MemAvailable` 充足、Swap 没有活动、没有 OOM，而业务延迟仍然高，就要把注意力转到宿主侧的落位与回收。

宿主侧的检查重点是 QEMU 进程的内存分布、压力与回收活动，看 `numastat -p` 是否落在预期节点、`smaps_rollup` 是否有大量 Swap、`/proc/pressure/memory` 是否升高、`vmstat` 是否有频繁换入换出，以及 `dommemstat` 里的气球与驱动统计是否异常。

```bash
# 宿主机侧：进程分布、回收压力与气球状态
$ numastat -p 18432
$ grep -E '^(Rss|Pss|Swap|Private_Dirty):' /proc/18432/smaps_rollup
$ cat /proc/pressure/memory
$ vmstat 1 3
$ virsh dommemstat vm01
$ grep -E '^(HugePages|AnonHugePages)' /proc/meminfo
```

这段命令组合的好处是把「位置」「成本」「压力」三条线索放在同一次采样里：`numastat -p` 看位置，`HugePages` 与宿主 THP 统计看大页成本，`smaps_rollup`、`PSI`、`vmstat` 与 `dommemstat` 看压力与气球；任何一条线索单独看都可能误判，放在一起才能确定主因。

举一个位置问题的例子：一台 32 vCPU、64 GiB 内存的虚机在 Guest 内内存充足、CPU 不高，但数据库查询延迟偏高，`numastat -p` 显示 QEMU 的私有内存有一半落在节点 1，而 vCPU 大多绑在节点 0，Guest 内只看到一个 NUMA 节点；把 `<numatune>` 改为 `strict` 绑定节点 0、配置 vNUMA 并把 vCPU 绑到节点 0 的核上，重新启动后 `numastat -p` 的分布集中到节点 0，查询延迟的 P99 随之下降。

再举一个成本问题的例子：一台大内存虚机没有使用显式大页，宿主 THP 处于 `madvise` 而 QEMU 内存没有标记 `MADV_HUGEPAGE`，Guest 内部也没有开启 THP，工作集扩大后 Guest 的 TLB miss 上升、内存带宽看起来没跑满但延迟明显；为虚机配置 2 MiB 显式大页并确认宿主 `HugePages_Free` 足够、Guest 内 `AnonHugePages` 有所增长之后，相同负载下的延迟与吞吐得到改善，但代价是宿主预留的 2 MiB 大页不能再被其他虚机使用。

压力问题的定位则更依赖时间相关性：如果业务延迟尖峰与宿主 `/proc/pressure/memory` 的抬升、`si/so` 的增长以及 `dommemstat` 中 `actual` 或 Guest 可用内存的变化同步出现，就说明压力来自宿主而不是 Guest 自身；处置可以是迁移到更空的宿主、降低超分比例、给关键虚机预留 `locked` 内存，或者把气球目标调回合理范围。

还要警惕几个常见反例：第一个反例是「加内存就能解决」，如果瓶颈在 NUMA 落位或 TLB，增加内存只会让跨节点访问的页面更多，延迟未必改善；第二个反例是「气球回收让宿主更健康所以一直开着」，气球减少的是 Guest 可用内存，业务内存使用率高的虚机会因此频繁回收甚至 OOM。

第三个反例是只关注宿主 `MemAvailable` 而忽略 Guest 的账本，宿主显示还有几十 GiB 可用，但某台虚机的气球目标已经被调低、Guest 内可用内存只剩几百 MiB，业务已经在频繁回收页缓存；第四个反例是把 KSM 节省量当成净收益，没有把 `ksmd` 的 CPU 占用与写时复制带来的延迟算进去。

举一个压力问题的现场例子：多台虚机在同一时段反馈延迟升高，Guest 内 `MemAvailable` 充足、没有 Swap、`%steal` 也接近零，但宿主 `/proc/pressure/memory` 持续抬升、`si/so` 有稳定流量，且 `smaps_rollup` 显示多个 QEMU 进程都有页被换出；把时间线与业务延迟对齐后确认根因是宿主内存超分叠加备份任务，短期做法是迁移关键虚机或调低气球目标，长期做法是降低超分比例并给备份窗口留出内存余量。

告警设计上，我不建议只对 `MemAvailable` 设一个绝对值阈值，因为大内存宿主与小内存宿主的可用量意义不同；更有用的组合是 `MemAvailable` 占比、`/proc/pressure/memory` 的 `some` 与 `full`、Swap 换入换出速率、`memory.events` 的 `high/max/oom_kill` 以及每台虚机的气球回收频率，按趋势和持续时长触发告警，再结合业务延迟确认影响面。

执行任何内存变更之后，验证要回到四个地方：Guest 是否识别到预期的内存与 NUMA 拓扑、宿主 `numastat -p` 的落位是否符合配置、大页与 THP 的统计是否真的变化、以及业务延迟与吞吐是否改善；只看到配置生效或者某个统计数字变好并不够，因为内存优化的最终判据仍然是业务指标。

在长期治理上，我倾向于把内存策略按业务等级分池而不是全平台统一：延迟敏感、内存稳定的虚机使用显式大页、`locked` 内存与严格的 NUMA 绑定；一般业务可以使用 THP 与适度超分；批处理与可中断负载可以使用气球、空闲页上报与更高的超分比例；这样每一类机制都在适合自己的池里发挥作用，不会在同一台宿主上互相抵消。

还要把内存观测与容量规划接起来，定期复核每台宿主的 `MemAvailable` 水位、PSI memory 的长期趋势、Swap 使用、气球回收频率与 OOM 事件，同时对照虚机实际的 `MemTotal`、Guest 使用量与业务增长；内存超分比例不是一次设定就永远成立的常量，业务内存曲线变化之后，原来安全的比例可能已经悄悄越过红线。

版本边界也要写进运维手册：EPT 与 NPT 依赖 CPU 特性与 KVM 配置，THP 的 `enabled`、`defrag` 与 `khugepaged` 参数在不同内核版本上默认值不同，显式大页需要启动前预留，free page reporting 需要 Guest 内核 5.7 与 QEMU 5.1 之后的支持，libvirt 的 `<memoryBacking>`、`free-page-reporting` 等字段也要看版本；把这些前提写清楚，才能避免在旧版本上照搬新配置。

从 CPU 到内存，虚拟化性能问题的共同点越来越清楚：Guest 看到的是一个被抽象过的硬件视图，宿主看到的是真实的线程、页框与设备，两者之间隔着调度器、页表与回收器；理解每一层在什么条件下把哪些代价传导给 Guest，你就能在超分、隔离、大页与回收之间做出有依据的选择，而不是靠堆配置碰运气。

## 总结

在今天这篇文章中，我为你详细讲解了 KVM 虚机内存的三层地址翻译、NUMA 落位、内存口径、HugePages 与 THP、virtio-balloon、free page reporting、KSM，以及宿主机内存压力如何通过 Swap 与 OOM 传导进虚机。

回顾整条主线，我们先从 GVA、GPA 与 HPA 三层地址出发，走了一遍 Guest 页表与 EPT、NPT 的两级翻译，理解了为什么虚机的 TLB miss 代价更高、为什么影子页表被硬件二级页表取代；接着我们把配置内存、当前内存、Guest 已用与宿主占用这四种口径拆开，用 `dommemstat`、`smaps_rollup` 与 `numastat -p` 说明同一台虚机为什么在不同视图里显示不同的内存数字，并把内存后端、预分配与 NUMA 策略串成了一条落位链路；然后我们比较了显式大页与透明大页的机制、收益与代价，指出大页降低翻译成本的同时也压缩了回收与超分的弹性；再往后我们拆开了气球、空闲页上报与 KSM 三条回收路径，明确了谁承担压力、谁需要配合；最后我们落到宿主内存压力、Swap 与 OOM，说明了宿主回收的是 QEMU 的匿名页，而 Guest 看到的是自己的物理内存，两本账之间需要靠观测对齐。

**内存虚拟化的本质，是把 GPA 映射到宿主页框，并由 Guest 与 Host 两侧共同决定回收。** 大页、NUMA、气球、KSM 与超分没有一项是纯收益，它们都在确定性、利用率与回收弹性之间做交换；你在现场要做的，是先分清问题属于位置、成本还是压力，再选择对应的观测入口与治理手段，而不是把所有开关一起打开。

在下一篇文章中，我们会从内存转到设备 I/O，沿着 [[Linux/KVM虚拟化与沙箱/04 virtio 与 vhost——虚拟磁盘、网卡的 IO 路径和队列|virtio 与 vhost]] 这条线，看看虚拟磁盘与网卡如何通过队列在 Guest 与宿主之间传递请求，以及 vhost 与 vhost-user 怎样把数据路径从 QEMU 手里接过去。

## 参考资料

1. Linux Kernel Documentation, *Memory Management*（NUMA、内存概念、回收与 OOM）: https://docs.kernel.org/admin-guide/mm/index.html
2. Linux Kernel Documentation, *Transparent Hugepage Support*: https://docs.kernel.org/admin-guide/mm/transhuge.html
3. Linux Kernel Documentation, *Kernel Samepage Merging*: https://docs.kernel.org/admin-guide/mm/ksm.html
4. Linux Kernel Documentation, *Free Page Reporting*: https://docs.kernel.org/mm/free_page_reporting.html
5. Linux Kernel Documentation, *KVM API*: https://docs.kernel.org/virt/kvm/api.html
6. libvirt, *Domain XML format*（`memoryBacking`、`numatune`、`memballoon`）: https://libvirt.org/formatdomain.html
7. OASIS, *Virtual I/O Device (VIRTIO) Version 1.2*（virtio-balloon 设备规范）: https://docs.oasis-open.org/virtio/virtio/v1.2/virtio-v1.2.html
8. QEMU Documentation, *System Emulation*: https://www.qemu.org/docs/master/system/index.html
