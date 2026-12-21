---
title: "05 热迁移性能——脏页速率、收敛、CPU 兼容性与中断时间"
date: 2026-12-21
tags: [Linux, KVM, 虚拟化, 性能优化]
keywords: [热迁移, live migration, 预拷贝, 后拷贝, 脏页速率, dirty logging, dirty ring, PML, 收敛, 停机窗口, auto-converge, post-copy, CPU 兼容性, CPU 模型, 特性协商, 迁移带宽, multifd, xbzrle, 块迁移]
aliases: [热迁移性能, 虚机热迁移, 迁移不收敛, 脏页速率与收敛]
---

# 05 热迁移性能——脏页速率、收敛、CPU 兼容性与中断时间

**摘要：**

在上一篇文章里，我们沿着 vring、通知与后端形态，把虚机磁盘与网卡的 I/O 路径拆了一遍，今天要做的，是在不中断业务的前提下把整台虚机搬到另一台宿主机，也就是热迁移，而它最难的地方并不只是把内存传过去，而是内存在传输过程中还在被持续改写。QEMU 先做全量预拷贝，再一轮轮补搬脏页，只有脏页产生速率低于迁移带宽，剩余量才会收敛，停机窗口才压得住，这期间还要通过 CPU 兼容性检查、保存 virtio 队列与设备状态、处理共享存储或块迁移，并在带宽、并发、自动收敛与后拷贝之间做取舍；文章会从迁移状态机出发，经过脏页追踪、收敛模型与停机窗口，再走到 CPU 特性协商、设备与网络状态、现场观测与业务影响度量，帮你在迁移不收敛或者停机时间失控时按层定位，文章也会交代每一步的观测命令、版本边界与常见误区，让你能把公式里的变量对应到现场能读到的数字，并区分哪些策略适合延迟敏感业务、哪些只适合可中断负载。

## 从一次热迁移说起：状态机、四个阶段与两类失败

在前一篇文章中，我为你详细讲解了 [[Linux/KVM虚拟化与沙箱/04 virtio 与 vhost——虚拟磁盘、网卡的 IO 路径和队列|virtio 与 vhost]] 的队列、通知与后端形态；今天我们要把这些设备状态与 CPU、内存一起放进一次正在运行的搬迁里，看看热迁移究竟在搬什么、按什么顺序搬、又是在哪一步卡住的。

热迁移（Live Migration）指在虚机持续运行的前提下，把它从一台宿主机搬到另一台宿主机，业务通常只感知到毫秒到百毫秒级的停顿；它与冷迁移的区别在于是否需要先关机，冷迁移简单、确定，但中断时间长，热迁移复杂，却把中断压到了很短。**它搬的不是一个静态镜像，而是一份还在被改写的运行状态。**

要把一台虚机搬走，需要搬的东西远不止内存：CPU 的寄存器与 MSR、内存页、中断控制器与时钟的状态、PCI 设备与 virtio 队列的配置、块设备的连接关系、网卡的 MAC 与端口绑定，凡是 Guest 能观察到的状态，目标端都要能重建出等价的一份。

这也是热迁移最难的地方。第一，状态在持续变化，内存页刚传完就可能被 Guest 改写；第二，停机窗口必须极短，业务能容忍的停顿往往只有几百毫秒；第三，源端与目标端的 CPU 特性、设备模型和网络拓扑未必完全一致，Guest 看到的世界必须在两端保持一致。

围绕这三个难点，热迁移的操作被拆成四个阶段：准备阶段做兼容性与资源检查，预拷贝阶段迭代搬迁内存，停机切换阶段暂停源端 vCPU、搬完剩余脏页与设备状态并在目标端恢复，收尾阶段释放源端资源并确认业务；准备阶段决定「能不能迁」，预拷贝与停机切换决定「迁得完迁不完」以及「停多久」。

从迁移流的内容看，QEMU 会先把 CPU 与设备状态、内存页按一定的顺序写进同一条流，目标端再按同样的顺序读回来；预拷贝阶段设备状态只做最终快照，真正反复传输的是内存页，所以分析迁移性能时，大部分时间都应该花在内存迭代与网络带宽上，而不是设备状态的序列化上。

迁移窗口的选择同样是性能的一部分：同样一台虚机，在业务高峰迁移可能因为脏页速率过高而拖上几十分钟，在凌晨低谷迁移也许几分钟就能收敛；计划维护应该把窗口与业务曲线对齐，而不是只在操作层面调参数。

在 libvirt 上触发一次典型的热迁移，命令大致是下面这个样子。

```bash
$ virsh migrate-setmaxdowntime vm01 200
$ virsh migrate --live --verbose --p2p \
    --bandwidth 800 --auto-converge \
    vm01 qemu+ssh://10.0.0.12/system
```

这段命令里，`virsh migrate-setmaxdowntime vm01 200` 先把最大可容忍停机时间设为 200 毫秒，`--live` 表示热迁移，`--p2p` 表示源端与目标端的 libvirtd 直接通信而不经过当前客户端，`--bandwidth 800` 把迁移带宽限制在 800 MiB/s，`--auto-converge` 允许在迁移不收敛时自动限制 vCPU；目标地址 `qemu+ssh://10.0.0.12/system` 描述了连接目标端的方式，实际生产里通常会换成专门的迁移网络或者 TLS 通道。

从状态机看，QEMU 把一次迁移分成几个阶段：初始化完成后进入 `active` 做预拷贝，预拷贝满足条件后进入 `completing` 做停机切换与剩余状态传输，最后进入 `completed`；如果启用了后拷贝，源端会在 `active` 之后进入 `postcopy-active`，目标端一边运行一边从源端按需拉页，失败时还可能停在 `failed` 或 `cancelled`。

```mermaid
%%{init: {'theme': 'dracula'}}%%
stateDiagram-v2
    [*] --> Setup
    Setup --> Active: 兼容性与资源检查通过
    Setup --> Failed: 检查失败或目标不可达
    Active --> Active: 补搬脏页，检查收敛
    Active --> Completing: 剩余脏页满足停机窗口
    Active --> PostcopyActive: 启用后拷贝
    Completing --> Completed: 目标端恢复 vCPU
    PostcopyActive --> Completed: 剩余页按需拉取完成
    PostcopyActive --> PostcopyPaused: 网络中断或源端异常
    Active --> Failed: 通道断开或写入失败
    Cancelled --> [*]
    Completed --> [*]
    Failed --> [*]
```

图 1 把热迁移的状态机画了出来，如上图所示，真正耗时间的是 `active` 里的循环：每一轮都把上一轮之后变脏的页再传一遍，直到剩余量足够小、能在停机窗口内传完，才进入 `completing`；后拷贝则把「补搬」挪到目标端运行期间按需完成，换来更短的停机，却把风险留在了源端还活着的这段时间里。

在迁移进行中，`virsh domjobinfo` 给出的字段可以帮助我们判断当前处在哪个阶段、剩余量趋势如何。

```bash
$ virsh domjobinfo vm01
Job type:         Unbounded
Operation:        Outgoing migration
Time elapsed:     18234 ms
Data processed:   17.42 GiB
Data remaining:   86.50 MiB
Data total:       16.00 GiB
Memory processed: 17.42 GiB
Memory remaining: 86.50 MiB
Memory total:     16.00 GiB
Memory bandwidth: 1024.0 MiB/s
Dirty rate:       20480 pages/s
Page size:        4096 bytes
Iteration:        6
Expected downtime: 112 ms
Setup time:       42 ms
```

这段输出里最值得看的是三个量：`Memory remaining` 表示当前还剩多少脏页没搬，`Dirty rate` 乘以 `Page size` 就是 Guest 每秒新增的脏数据量，`Memory bandwidth` 是迁移流实际达到的带宽；上面的例子里脏页速率约 80 MiB/s，带宽约 1 GiB/s，剩余量已经在 86.50 MiB，按带宽算最后的传输时间约 84 毫秒，加上设备状态保存与恢复，预计停机时间是 112 毫秒。

你可能会注意到 `Data processed` 比 `Data total` 还大，这是因为 `Data total` 统计的是 Guest 内存的总量，而 `Data processed` 包含了同一页在多次迭代中被重复发送的脏页数据；这个差值越大，说明预拷贝轮数越多、重复搬运越严重，也说明迁移正在被脏页速率拖着走。

把热迁移与冷迁移、故障疏散放在一起比较，可以看清它们各自解决什么问题。

| 操作 | 是否停机 | 主要动机 | 状态搬运范围 |
| :--- | :--- | :--- | :--- |
| 冷迁移 | 是 | 维护、均衡 | 磁盘与配置，内存不搬或关机后搬 |
| 热迁移 | 极短停顿 | 维护、均衡、避让 | 内存、CPU、设备与网络状态 |
| 故障疏散 | 源端已失效 | 故障恢复 | 依赖共享存储与重建流程 |

这张表里最关键的区别在最后一行：热迁移的前提是源端还能配合，它能把内存页、设备状态与队列索引交出来；故障疏散面对的是已经失联的源端，只能靠共享存储与重建流程恢复，所以疏散不会遇到脏页与收敛问题，而热迁移必然要面对。

从动机上看，热迁移主要服务于三类操作：计划维护，比如宿主机升级、换硬件；负载均衡，把热点宿主机上的虚机搬到空闲机器；风险避让，在某台机器出现内存或硬件预警时提前迁走；三类操作对迁移速度与窗口的要求不同，计划维护可以从容安排，均衡与避让通常需要更快完成。

在工程上，我们把「迁移失败」与「迁移不收敛」分开看待：迁移失败往往是前置条件不满足，比如 CPU 特性不兼容、目标端资源不足、迁移网络不通、存储不可达，特征是在准备阶段很快就有明确错误；迁移不收敛则是迁移已经进入 `active`，但剩余脏页长时间不下降，特征是慢，可能拖上几十分钟。

这两类问题的排查方向完全不同：失败要查兼容性、资源、连通性与设备可迁移性，不收敛要查脏页速率、迁移带宽、并发迁移与迁移策略；把两者混为一谈，就会在错误的方向上浪费时间，比如明明是 CPU 特性缺失，却去调带宽。**迁移失败查前置条件，迁移不收敛查运行期变量，两者的排查方向不能互换。**

从控制路径上看，libvirt 负责前置检查、生成 QEMU 迁移命令与目标端连接，真正搬运内存与设备状态的是 QEMU 的迁移线程，目标端的 QEMU 通过 `migrate-incoming` 进入接收状态；源端的迁移线程一边同步脏页位图，一边把内存页与设备状态写成迁移流，目标端按同样的顺序读回来并重建状态，这条控制路径与数据路径的分工，和 [[Linux/KVM虚拟化与沙箱/01 一台虚拟机如何运行——KVM、QEMU 与 libvirt 的职责与调用关系|一台虚拟机如何运行]] 里讲过的角色划分是一致的。

你也可以直接通过 QMP 看迁移的实时状态，字段比 `domjobinfo` 更贴近 QEMU 内部。

```bash
$ virsh qemu-monitor-command vm01 --pretty \
    '{"execute":"query-migrate"}'
{
  "return": {
    "status": "active",
    "total-time": 18234,
    "setup-time": 42,
    "expected-downtime": 112,
    "cpu-throttle-percentage": 0,
    "ram": {
      "transferred": 18712109056,
      "remaining": 90693632,
      "total": 17179869184,
      "dirty-pages-rate": 20480,
      "page-size": 4096,
      "dirty-sync-count": 7
    }
  }
}
```

这段 JSON 里，`status` 告诉你迁移阶段，`total-time` 与 `setup-time` 分别是总耗时与准备耗时，`expected-downtime` 是 QEMU 估算的停机时间，`ram.dirty-pages-rate` 与 `ram.page-size` 给出脏页速率，`ram.dirty-sync-count` 表示已经做过多少次脏页同步；这些字段与 `domjobinfo` 的输出一一对应，只是单位是字节和毫秒，做自动化判断时直接看 QMP 更准确。

需要明确的是，热迁移搬的是虚机的运行状态，不是业务的外部状态：Guest 写在共享存储上的数据、Guest 与其他系统建立的 TCP 连接、Guest 之外的应用缓存，并不会随着迁移自动搬走；共享存储让你不必搬磁盘，但迁移后目标端必须能访问到同一份卷，网络连接能不能保住，则取决于协议的容错能力与切换时的丢包情况。

现在我们已经知道迁移要经过哪些阶段、看哪些字段了，接下来要回答最核心的问题：迁移过程中那些被反复补搬的脏页到底是怎么产生的，内核又是怎样知道哪些页变脏的。

## 脏页从哪里来：KVM dirty logging、PML、dirty ring 与脏页速率

内存是热迁移中唯一持续变化的状态，QEMU 不能像搬一个文件那样把内存一次性拷走，因为拷的过程中 Guest 还在写；它需要在迁移开始时打开脏页追踪，先全量传一遍，再按追踪结果一轮轮补搬。

最经典的实现是脏页位图（dirty bitmap）：给 Guest 的每个物理页分配一个比特，Guest 写某页时内核对把该页标成脏，迁移线程每一轮同步位图、把脏页发出去、再清掉标记，下一轮继续追踪新的写入。**脏页追踪的本质，是用写保护把 Guest 的每一次首次写入变成一次可记录的缺页。**

位图本身占用的内存很小，16 GiB 虚机按 4 KiB 一页只需要 512 KiB 位图，真正昂贵的是维护位图的写保护缺页与每一轮的位图扫描；位图模式下迁移线程要逐段同步、逐段清零，内存越大、段数越多，扫描与锁竞争的成本越高。

在 KVM 上，这套机制靠的是内存槽上的脏页日志开关。QEMU 在 `KVM_SET_USER_MEMORY_REGION` 里带上 `KVM_MEM_LOG_DIRTY_PAGES` 之后，KVM 会把对应 Guest 物理页的 EPT 或影子页表项设为只写保护，Guest 第一次写某页时触发一次 EPT violation，KVM 在缺页处理里把该页标记为脏并恢复可写，之后 Guest 就可以正常写了。

```c
/* 简化示意：QEMU 开启脏页日志并通过 KVM 取回脏页位图 */
struct kvm_userspace_memory_region slot = {
    .slot = 0,
    .guest_phys_addr = 0,
    .memory_size = 16ULL << 30,
    .userspace_addr = (unsigned long)ram,
    .flags = KVM_MEM_LOG_DIRTY_PAGES,   /* 打开脏页追踪 */
};
ioctl(vm_fd, KVM_SET_USER_MEMORY_REGION, &slot);

/* 迁移线程每一轮取走并清除这一段的脏页位图 */
ioctl(vm_fd, KVM_GET_DIRTY_LOG, &dirty_log);
```

上面这段伪代码里，`KVM_MEM_LOG_DIRTY_PAGES` 是打开脏页追踪的开关，`KVM_GET_DIRTY_LOG` 把某一内存段从上次清零以来变脏的页复制出来，并清掉内核里的位图；QEMU 迁移线程拿到位图后，用 `memory_region_snapshot_and_clear_dirty()` 一类接口把脏页收集到一个快照里，再逐页写进迁移流。

`dirty-sync-count` 记录的就是这种「同步并取走脏页」的次数，它增长得越快，说明每一轮能带走的脏页越少、需要反复同步的次数越多；配合 `Memory remaining` 看，如果同步次数持续增加而剩余量不降，基本就能确认脏页速率超过了带宽。

脏页追踪不是没有代价的。写保护会让 Guest 的每一次首次写入都变成一次 EPT violation，KVM 需要停下来处理这个退出、改页表项、标记脏位；如果 Guest 的写入非常分散，触发的缺页次数会非常多，Guest 自身的性能会下降，迁移期间的脏页速率也可能被这次开销改变。

为了降低写保护缺页的成本，Intel 平台提供了 PML（Page Modification Logging，页修改日志）：CPU 在硬件里维护一个环形缓冲区，Guest 写一页时把该页的 Guest 物理地址记进日志，KVM 只需要定期读走日志、清空缓冲区，不必每次都通过 EPT violation 来处理；`kvm_intel` 模块提供 `enable_pml` 参数控制是否开启这项能力。

比 PML 更彻底的一层是 dirty ring。传统位图是全局的，迁移线程每轮要扫描整个内存的位图，vCPU 与迁移线程还会争抢同一份位图锁；dirty ring 为每个 vCPU 分配一个环形缓冲区，vCPU 在缺页时把脏页的 GFN 写入自己的环，QEMU 的脏页回收线程定期从每个环里取出记录，减少了全局锁与扫描成本。

```bash
# 在虚机 XML 里启用 KVM dirty ring（libvirt 7.5 与 QEMU 6.1 之后）
<features>
  <kvm>
    <dirty-ring state='on' size='4096'/>
  </kvm>
</features>

# 确认 QEMU 启动参数里带有 dirty-ring-size
$ ps -ef | grep qemu-system | grep -o 'dirty-ring-size=[0-9]*'
dirty-ring-size=4096
```

上面这段 XML 与进程参数展示的是 dirty ring 的开启方式：`size` 必须是 2 的幂，libvirt 允许的范围通常在 1024 到 65536 之间，最终会变成 QEMU 的 `-accel kvm,dirty-ring-size=4096`；dirty ring 需要 Guest 内存映射与 KVM 支持，用户态进程没有这个能力时 QEMU 会退回位图模式。

脏页速率（dirty rate）的定义很直接：Guest 每秒改写了多少内存页，乘以页大小就是每秒新增的脏数据字节数；QEMU 在迁移过程中统计的是 `dirty-pages-rate`（页每秒），页大小通常是 4096 字节，所以 20480 pages/s 对应的就是约 80 MiB/s。**脏页速率由业务写入强度与页大小共同决定，不是迁移参数能单独压下去的。**

```text
dirty_rate_bytes/s = dirty_pages_rate × page_size
80 MiB/s ≈ 20480 pages/s × 4096 B
```

上面这个换算看起来简单，但在现场经常被算错：有人把 `dirty-pages-rate` 当成字节数直接和带宽比较，也有人把 `Dirty rate` 的页大小按 2 MiB 大页去算；在 4 KiB 基页的虚机上，脏页速率就是页数乘以 4096，而在使用显式大页的虚机上，一次写入可能让整个大页变脏，位图与统计的口径需要按实际页大小修正。

脏页产生速率与业务类型强相关。读多写少的静态服务、只读查询、前端代理，脏页很少，迁移通常几分钟内就能收敛；写密集的数据库、缓存、日志聚合，脏页产生速度快，迁移会被拖长；小随机写会让大量 4 KiB 页各自变脏，顺序大块写虽然写带宽高，但脏页集中、单次补搬的效率反而更好。

Guest 内部的页缓存回写也会制造突发脏页：应用写入先进入 Guest 页缓存，过一会儿内核 flusher 再把它写回磁盘，这个写回动作会在迁移期间突然把一批页标脏；如果迁移窗口恰好撞上 Guest 的脏页回写高峰，你会看到 `dirty-pages-rate` 出现尖峰，剩余量突然上升，这不是迁移 bug，而是业务写入在 Guest 内部的时间错位。

所以「能不能迁」首先是一个业务特征问题，而不是调大带宽就能解决的问题。一个每秒写入 800 MiB 的虚机，在 1 GiB/s 的迁移带宽下可能勉强收敛，在 500 MiB/s 的带宽下永远追不上；而一个每秒只写十几 MiB 的虚机，即使带宽只有 200 MiB/s 也能顺利迁完。

在真正迁移之前，你可以用 libvirt 的脏页速率计算功能先测一测 Guest 的写入强度，这个功能需要 libvirt 7.2 与支持 `calc-dirty-rate` 的 QEMU。

```bash
# 在虚机上采样 10 秒，计算内存脏页速率
$ virsh domdirtyrate-calc vm01 --seconds 10 --mode=dirty-ring
$ virsh domstats vm01 --dirtyrate
Domain: 'vm01'
  dirtyrate.calc_status = 2
  dirtyrate.calc_start_time = 1766332800
  dirtyrate.calc_period = 10
  dirtyrate.calc_mode = dirty-ring
  dirtyrate.megabytes_per_second = 812
```

上面这段输出里，`dirtyrate.calc_status = 2` 表示计算完成，`dirtyrate.megabytes_per_second` 的单位是 MiB/s，这里的 812 表示 Guest 在采样窗口内每秒改写约 812 MiB 内存；`--mode` 支持 `page-sampling`、`dirty-bitmap` 与 `dirty-ring` 三种模式，前一种通过采样估算，后两种依赖位图或 dirty ring 给出更精确的结果，libvirt 8.1 之后才提供 `--mode` 参数。

你也可以通过 QMP 直接触发脏页速率计算，QEMU 5.2 之后提供了 `calc-dirty-rate` 与 `query-dirty-rate` 两个命令，后者返回 `dirty-rate`、`calc-time`、`sample-pages`、`mode` 等字段。

```bash
$ virsh qemu-monitor-command vm01 --pretty \
    '{"execute":"calc-dirty-rate","arguments":{"calc-time":10}}'
$ virsh qemu-monitor-command vm01 --pretty \
    '{"execute":"query-dirty-rate"}'
{
  "return": {
    "status": "measured",
    "start-time": 1766332800,
    "calc-time": 10,
    "sample-pages": 512,
    "mode": "page-sampling",
    "dirty-rate": 812
  }
}
```

上面这段 QMP 调用里，`calc-time` 是采样时长（秒），`query-dirty-rate` 返回的 `dirty-rate` 单位是 MiB/s，`sample-pages` 表示采样模式下每 GB 抽取的页数，`mode` 表示这次测量使用的计算方式；采样模式的开销小、适合快速摸底，但遇到突发写入时可能低估峰值，所以重要业务最好在接近真实迁移窗口的时间点多测几次。

测出来的脏页速率也不是一个固定值，它会随着业务负载、vCPU 数量、迁移期间是否开启自动收敛、是否启用 dirty ring 而变化；迁移开始后，QEMU 还会在 `active` 状态里持续更新 `dirty-pages-rate`，所以判断收敛时要看迁移期间的实时脏页速率，而不是只看迁移前那一次测量。

除了 Guest CPU 的写入，设备 DMA 写入 Guest 内存也会让页变脏，比如 virtio-net 的接收缓冲区、virtio-blk 的读缓冲区，以及用户在 Guest 内存里做 DMA 的设备；vhost 后端在迁移时需要开启脏页日志，把设备写进 Guest 内存的页也记录到迁移位图里，否则目标端拿到的可能是设备写入前的旧内容。

对于 vhost-user 或 vDPA 后端，脏页追踪还会涉及后端进程或硬件：vhost-user 需要通过迁移协议把日志基址与脏页信息交给后端，vDPA 则需要设备与驱动支持相应的日志能力；这也是为什么上一篇文章里说「换一种后端，可迁移性可能完全不同」，一个不支持脏页日志的加速后端，会让热迁移直接失去正确性。

到这里，我们已经知道脏页是怎么被追踪、怎么被计量的了；接下来的问题是如何根据脏页速率与带宽判断迁移能不能结束，以及停机窗口到底由哪些部分组成。

## 收敛条件与停机窗口：带宽、迭代、auto-converge 与 post-copy

预拷贝的模型可以写得非常简单：设虚机内存大小为 M，迁移有效带宽为 B，Guest 的脏页产生速率为 D；第一轮传完 M 之后，每轮要补搬的脏页量大约是按 `D/B` 的比例衰减的，只要 D 小于 B，剩余量就会越滚越小，最终进入停机切换。

把每一轮的账算细一点，第二轮开始时要搬的脏页，是第一轮传输时间 `M/B` 内产生的 `D×M/B`；如果这个量仍然大于零，下一轮传输它又需要时间，期间又产生新的脏页；只要 `r = D/B < 1`，第 k 轮要搬的数据量就是 `M×r^k`，总传输量是 `M/(1-r)`，理想情况下迁移总时间约 `M/(B-D)`。

**预拷贝的收敛条件只有一个：Guest 的脏页产生速率必须低于迁移的有效带宽。** 只要这个条件不成立，增加带宽只能推迟发散，不能改变结果，这也是为什么现场排查要先算脏页速率与带宽的比值。

```text
r = D / B
第 k 轮待传脏页 ≈ M × r^k
总传输量 ≈ M / (1 - r)
收敛条件：D < B（且需要为协议与设备状态留出余量）
```

上面的公式虽然做了理想化假设，但它能把现场现象解释清楚。假设 M 是 16 GiB，B 是 1 GiB/s，D 是 200 MiB/s，那么 r 是 0.2，第一轮 16 秒里产生约 3.2 GiB 脏页，第二轮传 3.2 GiB 需要 3.2 秒、期间产生约 640 MiB 脏页，第三轮约 128 MiB，几轮之后剩余量就降到停机窗口能容纳的水平；总传输量约 20 GiB，总时间约 20 秒。

如果 D 提高到 800 MiB/s，r 变成 0.8，每轮只缩小 20%，总传输量会膨胀到 80 GiB，迁移总时间超过 80 秒，而且轮数越多、重复传输越多；如果 D 超过 B，r 大于 1，剩余脏页会越积越多，迁移永远收敛不了，这时候再增加带宽也只能让发散得慢一点，或者把问题推迟到下一个瓶颈。

因此收敛的第一个旋钮是带宽。QEMU 的 `max-bandwidth` 限制迁移流每秒最多用多少字节，libvirt 的 `--bandwidth` 用 MiB/s 表示，而 QMP 的 `migrate-set-parameters` 用 bytes/s，单位换算错误是现场常见事故；比如你想给 800 MiB/s，在 QMP 里要写 `838860800`，写成 `800` 就只剩每秒 800 字节，迁移会慢得几乎不动。

```bash
# 用 QMP 设置迁移带宽、停机窗口与自动收敛参数
$ virsh qemu-monitor-command vm01 --pretty \
  '{"execute":"migrate-set-parameters","arguments":{
      "max-bandwidth": 838860800,
      "downtime-limit": 200,
      "cpu-throttle-initial": 20,
      "cpu-throttle-increment": 10,
      "multifd-channels": 4
  }}'
```

这段参数里，`max-bandwidth` 单位是 bytes/s，`downtime-limit` 单位是毫秒，`cpu-throttle-initial` 与 `cpu-throttle-increment` 是自动收敛的初始限速比例与每次递增量，`multifd-channels` 是并行迁移通道数；这些参数既可以在迁移开始前设置，也可以在 `active` 阶段动态调整，但要记住它们只影响 QEMU 的发送节奏，不会凭空增加物理链路容量。

实际有效带宽会低于链路带宽，因为迁移流里除了内存页还有页头、位图、设备状态与协议开销，启用 TLS 或压缩还会消耗 CPU；估算时要把有效带宽按链路速率的七八成来算，并给业务流量留出余量，这也是为什么生产上通常把迁移带宽设在链路容量的 50% 到 70%，而不是把整条链路占满。

收敛的第二个旋钮是降低脏页速率。最直接的办法是在业务低谷迁移，避开数据库批量写入、备份、日志聚合的高峰；如果业务不能停，QEMU 提供了自动收敛（auto-converge）与较新版本提供的 dirty-limit 两种机制，前者通过限制 vCPU 运行时间来减少 Guest 写入，后者直接按 vCPU 限制脏页产生速率。

自动收敛的工作原理是让 vCPU 线程按比例睡眠：QEMU 在迁移线程里监控每轮剩余量的下降速度，当发现迁移进展缓慢时，把 vCPU 的限速比例从初始值逐步提高，默认初始 20%、每次增加 10%、最高接近 99%；vCPU 被限速之后 Guest 跑得慢，写入变少，脏页速率下降，迁移就有机会收敛。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["开始一轮预拷贝：同步脏页位图"] --> B["发送脏页并统计剩余量"]
    B --> C{"剩余量是否下降？"}
    C -->|"下降明显"| D{"剩余量是否小于停机窗口容量？"}
    C -->|"停滞或下降很慢"| E["提高 vCPU 限速或降低 vCPU 脏页上限"]
    E --> A
    D -->|"是"| F["进入停机切换：停 vCPU、搬剩余页与设备状态"]
    D -->|"否"| G{"脏页速率是否小于有效带宽？"}
    G -->|"是"| A
    G -->|"否"| H["提高带宽、降低负载或改用后拷贝"]
    H --> A
    F --> I["目标端恢复 vCPU 并确认业务"]

    classDef q fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef a fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef b fill:#ffb86c,stroke:#ff79c6,color:#282a36
    class A,B,C,D,G q
    class F,I a
    class E,H b
```

图 2 把预拷贝的循环与决策点画了出来，如上图所示，迁移线程每一轮先同步位图、再发送脏页、再看剩余量趋势：下降明显就继续下一轮，停滞就尝试降低 Guest 的写入或提高带宽，直到剩余量能够装进停机窗口才进入切换；这张图里的分支，基本对应了现场排查不收敛时的几个处置方向。

自动收敛的代价是 Guest 性能：vCPU 被限速意味着业务在迁移期间变慢、延迟抬高，数据库事务、实时请求、心跳检测都可能受到影响；对延迟敏感的业务，自动收敛可能比迁移失败更糟，因为它把一次明确的失败变成了一段持续的性能劣化，所以是否启用它必须由业务对「迁移期间变慢」的容忍度决定。

**自动收敛是用 Guest 的性能换迁移的收敛，它对延迟敏感业务并不免费。** 启用之前要先确认业务能接受迁移期间的吞吐下降，或者把自动收敛限制在可中断业务与批处理虚机上。

QEMU 8.1 引入了 dirty-limit 能力，它建立在 KVM dirty ring 之上，通过一个独立的限速线程定期计算每个 vCPU 的脏页产生速率，并在发现超过 `vcpu-dirty-limit` 时给对应 vCPU 施加惩罚，让它的写入慢下来；与自动收敛相比，dirty-limit 更针对「脏页产生多」的 vCPU，不会一刀切地压慢所有 vCPU，对读多写少的大虚机更友好。

```bash
# dirty-limit 需要 KVM 开启 dirty ring，并设置每个 vCPU 的脏页速率上限
$ virsh qemu-monitor-command vm01 --pretty \
  '{"execute":"migrate-set-capabilities","arguments":{
      "capabilities":[{"capability":"dirty-limit","state":true}]}}'
$ virsh qemu-monitor-command vm01 --pretty \
  '{"execute":"migrate-set-parameters","arguments":{
      "vcpu-dirty-limit": 10240,
      "x-vcpu-dirty-limit-period": 1000
  }}'
```

上面这段命令里，`dirty-limit` 能力必须在迁移开始前打开，`vcpu-dirty-limit` 是每个 vCPU 每秒允许产生的脏页数，`x-vcpu-dirty-limit-period` 是计算周期（毫秒）；它要求 QEMU 启动时设置 `dirty-ring-size`，且内核与 KVM 支持 dirty ring，版本不够时这个能力不可用，不能把它当成所有环境都有的默认选项。

收敛的第三个旋钮是改变搬迁策略。除了预拷贝，QEMU 还提供后拷贝（post-copy）：源端只发送 CPU 状态、设备状态与最少的初始化内存，目标端立即恢复运行，Guest 访问到尚未传过来的页时触发缺页，由目标端的 userfaultfd 处理程序向源端请求那一页，源端再把页发过来。

后拷贝的优点是停机时间极短、总迁移时间相对可控，几乎不受脏页速率影响；缺点是目标端在迁移完成前高度依赖源端，源端如果在此期间宕机、网络断开或者被强制关机，Guest 的内存页就取不回来，虚机会停在缺页状态甚至彻底丢失。

**后拷贝把停机风险换成了源端存活风险，它要求源端在迁移完成前始终可靠可用。** 这个风险不是配置能消除的，只能通过业务分级与迁移窗口来控制，比如避开宿主维护窗口、避开网络变更窗口。

```bash
$ virsh migrate --live --p2p --postcopy --postcopy-after-precopy \
    --bandwidth 400 vm01 qemu+ssh://10.0.0.12/system
```

这段命令里的 `--postcopy` 打开后拷贝，`--postcopy-after-precopy` 表示先跑一段预拷贝再切到后拷贝：先尽量把大部分内存搬完，减少目标端的缺页次数，然后在剩余量还比较大或者脏页速率太高时切到后拷贝，用「运行时按需拉页」换取更短的停机窗口。

后拷贝期间，目标端 Guest 的每次缺页都会变成一次跨网络的页请求，页请求的延迟取决于迁移网络与源端的处理能力，所以后拷贝适合源端稳定、迁移网络可靠、业务对短暂缺页不敏感的场景；如果源端本身处在故障边缘，或者业务对延迟尖峰极其敏感，后拷贝的风险就超过了它带来的收益。

后拷贝期间可以用 `query-migrate` 里的 `ram.postcopy-requests` 观察源端已经收到的页请求数量，开启 `postcopy-blocktime` 能力后还能用 `postcopy-blocktime` 观察 vCPU 因等待远端页而被阻塞的总时间；如果这两个值持续上升而业务延迟变差，就要检查迁移网络的往返延迟与源端的处理能力。

在带宽利用上，较新的 QEMU 还提供了 multifd（多通道并行迁移）与 xbzrle 一类优化：multifd 把迁移流拆成多条连接并行发送，能更好地利用多核 CPU 与多条网络队列，代价是更多的线程与连接管理；xbzrle 通过缓存已经发送过的页，把重复内容编码成差异，适合页内容变化有规律的负载，但要消耗 CPU 做编码与解码。

这些优化都只能改善「同样的脏页与带宽下传得更快」，不能改变收敛条件本身：如果 D 大于 B，multifd 只是让 B 稍微变大，xbzrle 只是让重复页少传一点，二者都不能替代降低脏页速率或者换用后拷贝；把希望全寄托在压缩与多通道上，而不看业务写入与带宽的对比，往往会在现场得出错误结论。

multifd 的通道数不是越多越好：通道太少吃不满链路，通道太多会增加连接管理、TLS 会话与 CPU 开销；在源端 CPU 不宽裕的机器上，把 `multifd-channels` 开得很大反而会和业务 vCPU 争抢 CPU，迁移吞吐未必上升。

停机窗口（downtime）是热迁移对业务最直接的影响，它由四部分构成：源端暂停 vCPU 的时间、保存并发送设备状态的时间、发送最后一批脏页的时间、目标端加载状态并恢复 vCPU 的时间；前两项与设备数量、设备模型复杂度相关，第三项取决于剩余脏页量与带宽，第四项取决于目标端的 CPU 与内存准备情况。

`downtime-limit` 是 QEMU 用来决定何时进入停机切换的目标值，默认是 300 毫秒；迁移线程会根据剩余量与当前带宽估算 `expected-downtime`，当估算值低于限制时才进入 `completing`；如果剩余量一直很大，QEMU 会继续迭代，而不是立刻把 vCPU 停掉，所以它不会无限拉长一次停机，但可能让迁移在 `active` 里待很久。

```bash
# 迁移完成后查看真实的停机时间与总耗时
$ virsh domjobinfo vm01 --completed --keep-completed
Job type:         Unbounded
Operation:        Outgoing migration
Time elapsed:     22410 ms
Data processed:   20.18 GiB
Data remaining:   0 B
Data total:       16.00 GiB
Memory bandwidth: 942.0 MiB/s
Dirty rate:       0 pages/s
Iteration:        7
Expected downtime: 112 ms
Downtime:         118 ms
Setup time:       42 ms
```

这段输出里的 `Downtime: 118 ms` 才是业务真正经历过的停顿，`Expected downtime` 只是切换前的估算值，两者可能相差几十毫秒，因为设备状态保存、目标端恢复与网络切换都有固定开销；如果发现 `Downtime` 经常超出业务预算，先看剩余脏页是不是太大，再看设备状态保存是不是被大量设备拖慢，最后才考虑调整 `downtime-limit` 本身。

停机窗口的固定开销值得单独留意：一台挂了十几个 virtio 设备的虚机，设备状态序列化与反序列化会比只有磁盘和网卡的虚机慢；MSI-X 表、PCI 配置空间、virtio 队列索引、时钟与中断控制器状态都要逐个保存恢复，设备越多、状态越大，固定的那部分停机时间就越长，这部分不是靠提高迁移带宽能压缩的。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant Src as 源端 QEMU
    participant Dst as 目标端 QEMU
    participant G as 目标端 Guest
    Src->>Src: 暂停 vCPU，停止设备活动
    Src->>Src: 保存 CPU、时钟、virtio 队列与设备状态
    Src->>Dst: 发送最后一批脏页与设备状态
    Dst->>Dst: 加载状态、重建 virtio 队列与中断路由
    Dst->>G: 恢复 vCPU 运行
    G->>Dst: 访问尚未到达的页（仅后拷贝）
    Dst->>Src: 请求缺失页
    Src-->>Dst: 返回页内容
    Dst-->>G: 完成缺页处理
```

图 3 对比了停机切换与后拷贝在页传输上的区别，如上图所示，预拷贝会在恢复 vCPU 之前把所有剩余页发完，后拷贝则让目标端先跑起来，缺页时再回头向源端要页；前者把风险留在切换前，后者把风险留在切换后，选择哪一种取决于业务更能接受「长时间迁移」还是「迁移期间源端失效」。

## CPU 兼容性与状态一致性：CPU 模型、特性协商与设备状态

收敛条件决定「迁移能不能结束」，而 CPU 兼容性决定「迁移能不能开始」。Guest 在源端看到的 CPU 由 CPUID 描述，包括厂商、型号、指令集扩展、虚拟化特性、缓存与拓扑信息；目标端的 CPU 必须能向 Guest 提供同一套或者兼容的特性集合，否则 Guest 里已经按某个指令集编译好的程序，迁移后可能直接触发非法指令或者行为异常。

CPU 兼容性在 libvirt 里通过 CPU 模型（CPU model）来表达，常见的有四种模式：`host-passthrough` 把宿主 CPU 的特性原样暴露给 Guest，性能最好，但只适合在 CPU 特性完全一致或者至少目标端是超集的机器之间迁移；`host-model` 让 libvirt 根据宿主能力选一个最接近的标准模型并补上宿主特性，兼容性介于两者之间。

`custom` 模式由你显式指定一个标准模型与特性列表，可以精确控制 Guest 看到什么，是跨代集群里最常用的做法；`maximum` 则把 QEMU 知道的所有特性都打开，主要用于测试与诊断，不适合生产迁移。

`match` 与 `fallback` 这两个属性经常被忽略：`match='exact'` 要求 Guest 看到的 CPU 模型与特性严格匹配，`match='minimum'` 允许宿主向 Guest 提供更好的 CPU；跨代迁移时，把 `fallback` 设成 `allow` 可以让 libvirt 在目标端不认识模型名时退到相近模型，但这会改变 Guest 看到 CPUID，需要确认业务是否依赖。

```xml
<cpu mode='custom' match='exact' check='full'>
  <model fallback='forbid'>Skylake-Server</model>
  <feature policy='require' name='avx2'/>
  <feature policy='disable' name='pmu'/>
  <feature policy='require' name='spec-ctrl'/>
</cpu>
```

上面这段 CPU 配置里，`mode='custom'` 表示使用自定义模型，`model` 指定基线为 `Skylake-Server`，`fallback='forbid'` 表示目标端不支持这个名字的模型时直接失败而不是退回一个更老的名字，`check='full'` 让 libvirt 在启动与迁移时严格比对特性；三个 `<feature>` 分别用 `require`、`disable` 与 `require` 控制 AVX2、PMU 与 Spectre 缓解特性是否暴露给 Guest。

`check` 属性决定了 libvirt 在迁移前比对 CPU 的严格程度：`full` 会检查 Guest 配置里的所有特性在目标端是否可用，`partial` 只检查 Guest 实际可见的模型部分，`none` 跳过 CPU 比对；`fallback` 则决定模型名不可用时是否允许回退，跨代集群里把这两个属性配对使用，可以避免「明明目标端可用，却因为模型名对不上而拒绝迁移」的情况。

在准备迁移之前，你可以用 libvirt 的工具把两端 CPU 能力看一遍。`virsh cpu-models x86_64` 列出 libvirt 认识的所有标准模型，`virsh domcapabilities --virttype kvm` 给出当前宿主在 KVM 下能提供的 CPU 模型与特性列表，`virsh capabilities` 则给出宿主的完整能力 XML，包括 CPU、内存、拓扑与设备。

```bash
# 查看 libvirt 支持的标准 CPU 模型（节选）
$ virsh cpu-models x86_64 | head -8
qemu64
phenom
Core2Duo
Nehalem
Westmere
SandyBridge
IvyBridge
Haswell

# 查看当前宿主在 KVM 下的 CPU 模型与特性能力
$ virsh domcapabilities --virttype kvm | grep -A6 '<cpu>'
```

上面这两段输出分别回答「集群里有哪些模型可选」与「这台宿主实际支持哪些特性」；`cpu-models` 的输出只是模型名单，真正决定能不能迁的是 `domcapabilities` 里每个模型对应的特性以及宿主实际暴露的特性，只看名单不看特性，很容易得出「都是 x86_64 所以能迁」的错误结论。

当集群里有多台宿主机时，更可靠的做法是用 `virsh cpu-baseline` 计算这些宿主 CPU 能力的公共子集，把生成的模型写进虚机 XML 之后，再到目标端用 `virsh cpu-compare` 验证这份定义是否兼容。

```bash
# 取两台宿主的能力 XML，计算两者的公共 CPU 基线
$ virsh capabilities > host-a.xml
$ virsh capabilities > host-b.xml
$ virsh cpu-baseline host-a.xml host-b.xml
<cpu mode='custom' match='exact' check='full'>
  <model fallback='forbid'>Skylake-Client</model>
  ...
</cpu>

# 把生成的 CPU 定义带到目标端，验证目标宿主是否兼容
$ scp cpu.xml host-b:/tmp/cpu.xml
$ ssh host-b virsh cpu-compare /tmp/cpu.xml
CPU described in /tmp/cpu.xml is incompatible with host
```

上面这段流程把「凭经验选模型」换成了「用数据算基线」：`cpu-baseline` 取两端特性的交集，生成的模型可以直接写进虚机 XML；由于 `cpu-compare` 比对的是本机宿主，验证要在目标端执行，它能在迁移前告诉你目标端到底缺了哪个特性；在跨代集群里，基线通常由最老的那一代机器决定，新机器加入时如果特性是超集，基线可以保持不变。

需要明确的是，CPU 兼容性不是简单的「支持或不支持」，而是取决于 Guest 实际用到了哪些特性。一个只跑普通整数与浮点运算的业务，禁用 AVX-512 可能几乎没有影响；一个做加密、压缩、向量计算的业务，禁用 AVX2 或 AVX-512 可能直接让性能腰斩；一个依赖 PMU 做性能监控的业务，禁用 `pmu` 会让 Guest 里的 `perf` 看不到硬件事件。

**CPU 兼容性取决于 Guest 实际用到的特性，而不是宿主机支持列表的长度。** 这也解释了为什么同一个集群里，有的虚机可以跨代迁移，有的虚机换一台宿主就会在准备阶段失败。

具体到特性层面，有几类东西对迁移最敏感。第一类是时钟与定时器相关特性，比如 `invtsc`（不变 TSC）、`kvmclock`、`x2apic`，它们决定了 Guest 看到的时钟是否稳定、中断怎么投递；第二类是安全缓解特性，比如 `spec-ctrl`、`pcid`、`ibpb`、`amd-ssbd`，它们影响 Guest 的侧信道防护与 TLB 刷新成本；第三类是性能与虚拟化特性，比如 `pmu`、`vmx`、`svm`、`avx2`、`avx512f`。

QEMU 在 x86 CPU 模型上还有一个 `migratable` 属性，用来决定是否暴露那些会妨碍迁移的特性；在跨代迁移里，如果某个特性只在源端有、目标端没有，QEMU 或 libvirt 的检查会拒绝迁移，而不是等到 Guest 运行到那条指令时才崩溃。

把 CPU 兼容性与收敛条件放在一起看，你会发现它们解决的是两个独立问题：CPU 兼容性管「Guest 能不能在目标端正确执行」，脏页速率与带宽管「内存能不能在合理时间内搬完」；一个迁移可能在 CPU 检查阶段几秒内失败，也可能通过检查后卡在 `active` 阶段几十分钟，排查前先分清是哪一类。

CPU 状态本身也是迁移内容的一部分。QEMU 需要保存 vCPU 的通用寄存器、控制寄存器、MSR、FPU 与 XSAVE 状态、Local APIC 与 x2APIC 状态、TSC 与 kvmclock 的偏移，目标端把这些状态加载回 vCPU；如果两端对这些状态的理解不一致，Guest 可能出现时间跳变、中断丢失或者直接崩溃。

时钟状态的迁移尤其容易出问题：Guest 里的 TSC、kvmclock 与定时器必须与目标端的硬件时钟对齐，`invtsc` 关闭时 QEMU 可能通过 TSC scaling 或软件模拟来维持 Guest 的时间；如果两端 CPU 频率差异很大，Guest 的内核可能观察到时间跳变，表现为业务超时或定时任务抖动。

设备状态的迁移遵循同一个思路：**迁移的本质不是在两端复制字节，而是在目标端重建一份等价的虚机状态。** 除了 CPU 与内存，还要处理中断控制器（IOAPIC、LAPIC、PIC）、定时器（HPET、PIT）、PCI 配置空间、virtio 设备的配置与队列状态、MSI-X 的挂起中断、块设备与网卡的连接关系。

virtio 设备的迁移状态尤其值得关注，因为它的数据面在 Guest 与后端之间共享内存，Guest 的 vring 索引、设备配置、特性协商结果都要在目标端恢复；vhost-net 后端需要先暂停队列、取回 vring base，再在目标端重新设置内存表与队列地址；vhost-user 与 vDPA 则更复杂，需要后端支持暂停、取状态与恢复的协议，否则数据面会停留在源端。

```bash
# 查看虚机里需要迁移的设备与 CPU 配置
$ virsh dumpxml vm01 | grep -E '<cpu|<model|<feature|bus=.virtio.|<interface|<disk' | head -20
<cpu mode='custom' match='exact' check='full'>
  <model fallback='forbid'>Skylake-Server</model>
  <feature policy='disable' name='pmu'/>
  <disk type='network' device='disk'>
  <target dev='vda' bus='virtio'/>
  <interface type='bridge'>
  <model type='virtio'/>
```

这段 `dumpxml` 的输出把虚机迁移前要核对的三类东西放在了一起：CPU 模型与特性、磁盘的连接方式、网卡的模型与后端；磁盘是共享存储还是本地盘、网卡是 virtio 还是直通、是否挂了 vhost-user 或 vDPA 设备，都会改变迁移的可行性与步骤。

磁盘的处理有两种基本方式。使用共享存储时，卷由源端与目标端共同访问，迁移只需要把虚机对卷的连接关系切过去，不需要搬数据；使用本地盘时，要么先通过块迁移把磁盘数据搬到目标端，要么先把本地盘镜像成共享存储上的卷再迁移，前者的代价是磁盘容量通常远大于内存，而且磁盘在搬运过程中也会被写入，需要自己的一套脏页追踪。

```bash
# 本地盘场景：把磁盘内容随虚机一起迁移
$ virsh migrate --live --p2p --copy-storage-all \
    --bandwidth 600 vm01 qemu+ssh://10.0.0.12/system
```

这段命令里的 `--copy-storage-all` 会触发块迁移，把本地盘的全部内容随迁移流一起搬走，`--copy-storage-inc` 则只传输增量块；块迁移会同时追踪内存与磁盘两套脏页，收敛问题比纯内存迁移复杂得多，磁盘容量越大、写入越频繁，迁移总时间越长，所以生产上更推荐先把磁盘放到共享存储再由热迁移搬内存。

共享存储也不是零成本的：源端与目标端都必须能访问到同一个卷，并且对缓存一致性的假设要一致，RBD、NFS 与 iSCSI 的客户端缓存、锁与重连行为各不相同；迁移前要确认目标端的卷映射、权限与挂载路径，否则虚机恢复后会出现磁盘不可用或者数据不一致。

网络状态的迁移同样有几层：Guest 里的 virtio-net 设备配置、MAC 地址、队列状态会随虚机一起迁移；宿主侧的端口绑定（网桥端口、OVS 端口、VLAN 配置）需要在目标端提前准备好，否则虚机起来之后网卡没有可达的路径；Guest 与外部建立的 TCP 连接不会随迁移「搬走」，只能依赖 TCP 的重传与重连机制在切换后恢复。

这里有两个常被忽略的细节：源端与目标端的网络拓扑必须一致，迁移后虚机所在网段、VLAN、安全组与路由要能打通；宿主上的 conntrack、NAT、防火墙连接跟踪状态不在迁移范围内，如果端口绑定依赖这些状态，迁移后已有连接可能被丢弃；直通网卡（SR-IOV VF、PCI passthrough）与物理位置绑定，通常不能热迁移，这类设备会把虚机钉在源端宿主机上。

迁移网络本身也需要规划：`--tunnelled` 会把迁移流封装在 libvirtd 的连接里，省去额外的端口开放，但会多一层封装与转发；直连的 `tcp://` 或 TLS 通道性能更好，却要求两端开放端口并做好访问控制；无论哪种方式，迁移流与业务流量走同一张网卡时，都要靠限速与分时保护业务。

除了 CPU、内存、磁盘与网络，还有一些状态会悄悄影响迁移成功率：固件与机器类型（比如 `pc-i440fx` 与 `pc-q35` 的版本差异）、中断控制器模式（`kernel-irqchip` 的 split 与 on）、时钟源、TPM 与随机数设备、挂在虚机上的 USB 或 GPU 设备；其中任何一项在两端不一致，都可能让迁移在准备阶段失败或者让 Guest 起来后行为异常。

版本边界在这里也要写清楚：CPU 模型名与特性列表随 QEMU 版本变化，老 QEMU 不认识的新模型名会让 `fallback='forbid'` 直接失败；dirty ring、dirty-limit、multifd 这些迁移特性也各有自己的 QEMU、libvirt 与内核版本门槛；跨版本迁移时，通常要保证目标端的 QEMU 不早于源端，并且两端的机器类型与设备模型兼容，否则就要在源端先做一次兼容性配置。

## 现场定位与业务影响：不收敛、停机窗口与迁移实验

回到现场，热迁移的性能问题可以拆成三条线：一条是「能不能开始」，对应 CPU 兼容性、设备可迁移性与资源检查；一条是「能不能结束」，对应脏页速率、带宽与收敛策略；还有一条是「结束时业务疼不疼」，对应停机窗口、迁移期间的资源竞争与网络切换。

先看不收敛。判断不收敛的依据不是迁移跑了多久，而是剩余量的趋势：`virsh domjobinfo` 里 `Memory remaining` 按迭代一轮轮上升或者长期持平，`Dirty rate × Page size` 持续大于 `Memory bandwidth`，就说明当前的写入速度超过了迁移速度；如果剩余量在缓慢下降，只是总时间长，那属于「慢」而不是「不收敛」，处置方式完全不同。

```bash
# 迁移卡住时的现场采样：连续看几轮剩余量与脏页速率
$ virsh domjobinfo vm01
$ virsh domjobinfo vm01
$ virsh domstats vm01 --dirtyrate
Domain: 'vm01'
  dirtyrate.megabytes_per_second = 1180
  dirtyrate.calc_mode = dirty-ring
```

上面这组采样把迁移进度与 Guest 侧的脏页速率放在一起看：如果 `domjobinfo` 的剩余量在涨，而 `domstats` 的脏页速率也在一千多 MiB/s，那么问题多半出在 Guest 的写入强度本身；如果 Guest 脏页速率不高，但 `Memory bandwidth` 上不去，就要把注意力转到迁移限速、链路拥塞、并发迁移或源端 CPU 上。

定位不收敛可以按三层展开：第一层看 Guest 脏页速率，确认业务写入、vCPU 数量、Guest 页缓存回写与迁移期间是否开启了自动收敛；第二层看迁移带宽，确认 `max-bandwidth`、物理链路利用率、是否有多台虚机同时迁移、TLS 与压缩是否消耗了源端 CPU；第三层看策略，确认 `downtime-limit` 是否过紧、是否应该启用 auto-converge 或 dirty-limit、是否应该切到后拷贝。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["迁移长时间停在 active"] --> B{"Memory remaining 是否持续下降？"}
    B -->|"持续下降但很慢"| C{"Dirty rate 与带宽比值是否接近 1？"}
    B -->|"持平或上升"| D{"Dirty rate × Page size 是否大于带宽？"}
    D -->|"是"| E["查 Guest 写入、vCPU 数量与页缓存回写"]
    D -->|"否"| F["查迁移限速、链路拥塞与并发迁移"]
    C -->|"是"| E
    C -->|"否"| F
    E --> G["低谷迁移、限速业务写入、启用 auto-converge 或 dirty-limit"]
    F --> H["提高 max-bandwidth、暂停其他迁移、检查源端 CPU"]
    G --> I{"仍不收敛？"}
    H --> I
    I -->|"源端稳定且追求短总时长"| J["改用 pre-copy 加 postcopy"]
    I -->|"源端不稳定或业务敏感"| K["推迟迁移、冷迁移或换宿主机"]

    classDef q fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef a fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef b fill:#ffb86c,stroke:#ff79c6,color:#282a36
    class A,B,C,D q
    class E,F,G,H a
    class J,K b
```

图 4 把不收敛的定位路径收成了几个判断点，如上图所示，先看剩余量趋势，再分辨是脏页太快还是带宽太慢，然后按业务可接受的代价依次尝试低谷迁移、限速写入、自动收敛、提高带宽与后拷贝；这条路径强调的是先测量再改参数，而不是一上来就把带宽拉满或者把自动收敛打开。

我们来看一个具体的不收敛例子。一台 32 GiB 内存的虚机运行写入密集的缓存服务，迁移带宽限制在 300 MiB/s，迁移跑了二十分钟后 `Memory remaining` 一直在 4 GiB 到 6 GiB 之间波动；`domjobinfo` 显示 `Dirty rate` 约 12 万 pages/s，按 4 KiB 换算接近 470 MiB/s，已经超过带宽，同时宿主上还有另一台虚机在往同一个目标端迁移。

这个例子的根因是三个因素叠加：Guest 写入产生的脏页速率超过带宽、带宽被限制得过低、并发迁移进一步分走了有效带宽；处置上要先暂停另一台迁移，再把 `max-bandwidth` 提到链路能承受的上限，如果 Guest 的写入仍压不住，就要么安排到业务低谷，要么启用 dirty-limit 或 auto-converge，最后才考虑后拷贝或者改期。

第二个常见例子是迁移在准备阶段立刻失败，错误信息里出现 CPU 特性不兼容或者 `unsupported configuration`；这时候不要反复重试，而应该去比对源端虚机的 CPU 配置与目标端的 `domcapabilities`，确认缺的是哪个特性、这个特性是不是业务真正需要的；如果业务不依赖，就在自定义模型里禁用或改成 `optional`，如果业务依赖，就换一台支持的宿主或降低源端虚机的 CPU 模型。

第三个常见例子是迁移成功了，但业务侧记录到一次明显的延迟尖峰，`virsh domjobinfo --completed` 显示 `Downtime` 有七八百毫秒，远超设定的 200 毫秒；查看迁移日志会发现最后一批剩余页很大，因为迁移期间 Guest 恰好有批量写入，同时虚机挂载了较多设备，设备状态保存占了一部分时间；这类问题的处置是让收敛更充分、减少不必要的设备、把 `downtime-limit` 与业务超时预算对齐，而不是单纯把带宽调大。

第四个常见例子是停机时间很短，但迁移期间业务吞吐掉了一半。这类问题往往不是停机窗口造成的，而是迁移流量与业务流量争抢网络、迁移线程与业务 vCPU 争抢 CPU、或者自动收敛把 vCPU 限速了；`cpu-throttle-percentage` 在 `query-migrate` 里会显示当前限速比例，宿主上的网卡利用率与 `tc -s qdisc` 能看出迁移流对出口队列的占用，Guest 内的 `ss -i` 与业务延迟曲线则能确认是否出现了重传与排队。

```bash
# 宿主侧：观察迁移期间的网卡流量与队列状态
$ sar -n DEV 1 5 | grep -E 'eth0|IFACE'
$ tc -s qdisc show dev eth0

# Guest 内部：观察 TCP 重传与连接状态
$ ss -tin | grep -E 'retrans|rtt' | head -5
```

上面这组命令把迁移期间的网络影响拆成两个视角：宿主侧的 `sar` 看总流量是否把业务网卡打满，`tc -s qdisc` 看出口队列有没有堆积与丢包；Guest 内的 `ss -tin` 看 TCP 是否因为短暂停顿触发重传；如果宿主网卡已经接近饱和而 Guest 侧出现重传，说明迁移流量与业务流量在共享同一条链路，需要限速、分时或者分网。

业务影响的度量应该分三个时间尺度：毫秒级是停机窗口内的短暂停顿，对应业务是否出现连接超时或请求失败；秒到分钟级是迁移期间带宽与 CPU 竞争造成的吞吐下降与延迟上升；分钟到小时级是迁移不收敛或迁移失败导致的持续影响；只看停机窗口会漏掉后两类，只看总迁移时间又会忽略停机瞬间的业务感受。

**迁移对业务的影响由停机窗口、迁移期资源竞争与源端风险三部分叠加而成。** 只盯住 `Downtime` 一个数字，往往会在迁移看似成功时漏掉业务吞吐下降或者连接重传。

把迁移指标接进监控时，至少应该采集 `domjobinfo` 的剩余量、脏页速率、带宽与预计停机时间，以及宿主侧的网卡利用率、迁移线程 CPU 与业务侧的延迟和错误率；只有把迁移进度与业务指标放在同一条时间线上，才能判断一次迁移到底影响了什么。

停机窗口的预算要从业务侧反推，而不是拍一个数字。一个依赖 TCP 长连接的网关，几百毫秒的停顿可能只会触发一次快速重传，业务几乎无感；一个对延迟敏感的交易系统，几十毫秒的停顿就可能触发上游超时；一个做批量计算的虚机，对停机窗口不敏感，但对总迁移时间敏感；把业务等级与迁移策略对应起来，比给所有虚机套同一组参数更可靠。

迁移对磁盘的影响取决于存储方式：共享存储上的虚机迁移时，磁盘 I/O 路径只是从源端切到目标端，迁移流量不包含磁盘数据；块迁移则会把磁盘数据放进迁移流，与内存脏页争抢带宽，目标端的磁盘还要承受写入压力；如果一定要做块迁移，最好在业务低谷进行，并给磁盘迁移留出比内存更多的带宽与时间。

对于使用 vhost-user 或 vDPA 后端的虚机，迁移前还要确认后端是否支持迁移：vhost-user 后端要能处理暂停、取队列状态与恢复的协议消息，vDPA 设备要支持暂停与恢复，直通网卡与 SR-IOV VF 通常不能迁移；如果这些条件不满足，迁移会在准备阶段被拒绝，而不是等到 `active` 阶段才发现，所以预检清单里应该把它们列出来。

把后拷贝当作默认选项同样不对：它的缺页请求会把迁移网络变成 Guest 运行时的热路径，网络抖动会直接变成 Guest 的缺页延迟；如果迁移网络质量不稳定，或者源端在迁移窗口内可能被维护、重启，后拷贝的风险可能比一次长时间预拷贝更大。

迁移并发需要控制，不是把所有虚机同时往目标端送：同一台宿主机上同时迁移的虚机越多，每条迁移流分到的带宽越少、源端迁移线程与业务 vCPU 争抢越严重；按宿主设置并发上限与总带宽配额，比在每台虚机上单独调 `max-bandwidth` 更能控制整体影响。

```bash
# 迁移前检查：虚机设备、CPU 模型与目标端能力
$ virsh dumpxml vm01 | grep -E '<cpu|<model|<interface|<disk|<hostdev'
$ virsh domcapabilities --virttype kvm | grep -A8 '<cpu>'
$ scp cpu.xml host-b:/tmp/cpu.xml
$ ssh host-b virsh cpu-compare /tmp/cpu.xml
```

上面这几条命令适合放在迁移前的人工检查步骤里：`dumpxml` 列出 CPU 与设备配置，`domcapabilities` 给出目标端能力，`cpu-compare` 在目标端验证 CPU 定义是否兼容，把兼容性问题提前暴露出来；需要提醒的是，这些检查只能覆盖 libvirt 层面能判断的部分，脏页速率与带宽是否足够，仍然要靠真实负载下的实验来验证。

对迁移能力的验证最好做成实验，而不是凭经验判断。实验的基线是虚机在典型负载下的脏页速率与可用带宽，变量是负载强度、迁移带宽、是否启用自动收敛或 dirty-limit、是否启用后拷贝，观察指标是收敛时间、停机窗口、迁移期间业务延迟与宿主 CPU；每次只改一个变量，并记录宿主机型号、CPU 模型、网络链路、存储类型与 QEMU 版本，这样的结论才能复用到别的机器上。

实验记录建议至少包含这些字段：两端 CPU 型号与 CPU 模型、QEMU 与 libvirt 版本、机器类型、网络链路与限速、存储类型、Guest 负载特征、迁移前脏页速率、迁移期带宽与轮数、实际停机时间、业务延迟变化；缺了其中任何一项，结论都很难在另一套环境里复现。

在这条实验主线里，[[Linux/KVM虚拟化与沙箱/06 虚拟化性能实验——基线、干扰负载与跨 Guest-Host 定位|虚拟化性能实验]] 会给出更完整的实验设计与跨 Guest-Host 定位方法；而如果你关心的是 Kata 容器、嵌套虚拟化这些场景下的迁移约束，可以继续看 [[Linux/KVM虚拟化与沙箱/07 Kata、嵌套虚拟化与迁移能力约束|Kata、嵌套虚拟化与迁移能力约束]]，那里的隔离边界与设备直通会让本文的迁移条件变得更严格。

平台侧的实例生命周期与疏散流程，可以对照 [[云原生/OpenStack/05 实例生命周期与迁移实战|实例生命周期与迁移]]；如果源端宿主机已经失联、需要做故障疏散而不是热迁移，恢复决策与 Fencing、Masakari 的配合可以看 [[SRE/CVM集群可靠性工程/04 宿主机失联——故障检测、Fencing、Masakari 与恢复决策|宿主机失联]]；本文讨论的始终是源端还能配合时的热迁移，这也是它和故障疏散最根本的分界线。

最后把几个常见误区收拢一下。第一，把迁移前测到的脏页速率当成迁移期间的固定值，忽略了迁移本身与业务波动会改变脏页速率；第二，只看链路带宽，不看有效带宽与协议开销，也不给业务流量留余量；第三，把 `downtime-limit` 当成保证值，忽略设备状态保存与目标端恢复的固定开销；第四，把 CPU 兼容性简化成「支持列表比对」，忽略 Guest 实际用到的特性与检查策略；第五，在源端不稳定时使用后拷贝，或者在延迟敏感业务上默认启用自动收敛。

**先测量再改参数，比一上来就加大带宽或打开自动收敛更接近问题本身。**

版本与边界方面，KVM dirty ring 从 Linux 5.11 开始进入内核，QEMU 6.1 与 libvirt 7.5 之后提供了配置入口，dirty-limit 从 QEMU 8.1 开始提供并要求 dirty ring，libvirt 7.2 提供脏页速率计算、8.1 增加计算模式选择；后拷贝、multifd 与 xbzrle 也各有自己的版本与兼容性限制；跨版本迁移时，先核对 QEMU、libvirt、内核与机器类型，再谈参数调优，才不会把版本差异误判成性能问题。

## 总结

在今天这篇文章中，我为你详细讲解了热迁移的状态机与阶段划分、KVM 的脏页追踪机制、预拷贝的收敛条件与停机窗口、自动收敛与后拷贝策略，以及 CPU 兼容性、设备与网络状态的一致性要求。我们从迁移要搬哪些状态出发，理解了为什么热迁移的难点在于内存持续被改写，随后拆开了脏页位图、PML 与 dirty ring 的工作方式，并用 `dirty-pages-rate` 与带宽的比值推导出预拷贝的收敛模型；接着我们讨论了停机窗口的构成、`downtime-limit` 的作用、auto-converge 与 dirty-limit 的代价，以及后拷贝用源端依赖换取短停机的取舍；最后我们走到 CPU 模型与特性协商、virtio 队列与设备状态、共享存储与块迁移、网络拓扑与不可迁移设备，并用现场定位路径与实验方法把这些条件放回一次真实的迁移操作里。

**热迁移能不能收敛，取决于 Guest 的脏页速率与迁移有效带宽的对比；迁移会不会成功，取决于两端 CPU 与设备状态能否重建出等价的一份。** 带宽、自动收敛、dirty-limit 与后拷贝都只是在这两个约束下做交换，前者用业务性能换收敛，后者用源端可用性换停机时间，理解每一笔交换的代价，才能在维护窗口、业务等级与风险之间做出有依据的选择。

在下一篇文章中，我们会从单次操作转向实验方法，沿着 [[Linux/KVM虚拟化与沙箱/06 虚拟化性能实验——基线、干扰负载与跨 Guest-Host 定位|虚拟化性能实验]] 这条线，看看怎样为虚拟化性能建立可对照的基线、注入单变量干扰负载，并跨 Guest 与 Host 定位问题。

## 参考资料

1. QEMU Documentation, *Migration*: https://www.qemu.org/docs/master/devel/migration/index.html
2. QEMU Documentation, *Postcopy Migration*: https://www.qemu.org/docs/master/devel/migration/postcopy.html
3. QEMU Documentation, *Dirty Limit*: https://www.qemu.org/docs/master/devel/migration/dirty-limit.html
4. QEMU Documentation, *QEMU QMP Reference Manual*: https://www.qemu.org/docs/master/interop/qemu-qmp-ref.html
5. libvirt Documentation, *Guest Migration*: https://libvirt.org/migration.html
6. libvirt, *Domain XML format* (CPU model, dirty-ring, migration parameters): https://libvirt.org/formatdomain.html
7. Linux Kernel Documentation, *KVM API*: https://docs.kernel.org/virt/kvm/api.html
8. OpenStack Nova Documentation, *Live Migration*: https://docs.openstack.org/nova/latest/admin/live-migration-usage.html
