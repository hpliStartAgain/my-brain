---
title: "08 CGroups 内存子系统：容器内存隔离的底层实现"
date: 2026-12-21
tags: [Linux, 内存管理, cgroups, 容器, 云原生]
keywords: [cgroup v2, memory.max, memory.high, memory.low, memory.min, memory.current, memory.stat, memory.events, memcg OOM, PSI, OOMKilled, working set, writeback]
aliases: [CGroups 内存子系统, cgroup memory, memcg, 容器内存限制]
---

# 08 CGroups 内存子系统：容器内存隔离的底层实现

**摘要：**

在前面的文章里，我们沿着回收、swap 与 OOM Killer 走完了整机的内存治理，也在大页那一篇里看到了页池与容器账本之间那层特殊关系，但当这些机制放进一棵 cgroup 树、再被切成成百上千个容器时，同一个「内存上限」会变成四档语义、三本账与几个时刻的交叠。本文先从一次「没超 limit 却被 OOMKilled」的现场出发，把档位、账本与时刻三个维度分开，再沿着 cgroup v1 的多棵树走到 v2 的统一树，解释 memory.current、memory.stat 与 swap 侧计数器各自记了什么，以及 tmpfs、shmem、内核对象与 socket 缓冲区为什么会让账本与直觉不一致。接着我们逐档拆开 memory.min、memory.low、memory.high 与 memory.max，走完 charge、直接回收、脏页回写、节流与 memcg OOM 的完整链路，并用 PSI 与 memory.events 把等待时间与触发次数分开观测。文章最后把没超 limit 仍然 OOMKilled 拆成七类可检验的成因，给出每一类的判据与处置，并落到 Kubernetes 与 systemd 的配置边界上，文中涉及的版本差异与参数取值都以目标机器的内核和发行版文档为准，示例输出只用于说明口径，不代表基准数据。

## 从一次 OOMKilled 说起：容器内存不是一个数字

在上一篇文章中，我为你详细讲解了 [[Linux/内存管理/07 大页内存 HugePage：TLB Miss的终极解法|大页内存 HugePage]] 如何用更粗的页粒度摊薄 TLB 未命中，也提到了大页池与 memcg 账本之间那层特殊关系；今天我们把视角转到容器，看看 [[Linux/内存管理/04 内存回收：kswapd、LRU与直接回收的博弈|内存回收]] 与 [[Linux/内存管理/06 OOM Killer：内存耗尽时内核如何做出生死抉择|OOM Killer]] 的机制放进一棵 cgroup 树之后，会变成什么样。

假设一个内容服务在凌晨被重启，`kubectl describe pod` 里写着 `Reason: OOMKilled`、`Exit Code: 137`，容器的 limit 是 3Gi，可监控面板上那一刻的内存曲线只有 2.4Gi，节点事件里也没有内存告警，值班同学的第一反应往往是「没超限为什么被杀」。

这个反应合理，却错在同一个地方：把「我看到的那个数字」当成了「内核据以判定的那个数字」，而容器内存从来不是一个数字，而是一组互相咬合的约束。

要解释一次 OOMKilled，至少要把三件事分开：被杀的那一刻触发的到底是哪一档限制，参与判定的账本是哪个 cgroup 层级上的哪一类内存，你读到的数值与内核判定的数值之间又隔了多久，这三件事分别对应档位、账本与时刻三个维度。

在往下拆这三个维度之前，我们先要看清它们脚下那棵 cgroup 树，因为没有树就没有层级，没有层级就没有「本级加后代」的账本，也就没有后面所有的错位。

cgroup 的全称是 Control Group，也就是控制组，它不是为容器发明的，最早是为了让一台机器上的批处理任务与在线服务互不干扰，把进程按组组织、再按组分配资源，这套机制在 2008 年前后随 Linux 2.6.24 进入主线。

容器把这套机制从运维工具提升成了隔离地基，Docker 的 `--memory`、Kubernetes 的 `limits.memory`、systemd 的 `MemoryMax=`，最终都落成对同一个控制器的写操作，同时容器又给这套机制加上了短生命周期与深层嵌套两条新约束。

v1 的默认形态是每个控制器一棵树，memory 有一棵、cpu 有一棵、blkio 有一棵，进程在每棵树上的位置互不相干，一个进程可以在 memory 树里属于 web 组，同时在 cpu 树里属于 batch 组。

这种自由度在早期被视为优点，不同资源可以有不同的分组策略，但在实践中很快变成一致性灾难：同一个「组」在不同控制器下含义不同，用户态工具要给每个控制器单独维护一套挂载点与迁移逻辑，跨控制器的原子操作几乎无法实现。

v2 把这一切收敛成一棵树，所有控制器共享同一套层级，进程在 memory、cpu、io 上的位置永远一致，控制器要启用必须显式写 `cgroup.subtree_control`，而且只能自顶向下逐层分发。

代价是灵活性，收益是可推理：看到 `/proc/<pid>/cgroup` 里那行 `0::/kubepods.slice/...`，你就同时知道了这个进程在内存、CPU、I/O 三个维度上的归属，排查时不再需要在几棵树之间对账。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph V1["v1：每个控制器一棵树"]
        M["memory 树"] --> M1["memory/web"]
        M --> M2["memory/db"]
        C["cpu 树"] --> C1["cpu/web"]
        C --> C2["cpu/batch"]
        B["blkio 树"] --> B1["blkio/web"]
    end
    subgraph V2["v2：统一的一棵树"]
        R["/"] --> W["web.slice"]
        R --> D["db.slice"]
        W --> W1["web/nginx"]
        D --> D1["db/mysql"]
    end
    V1 -.->|"同一进程位置不一致"| X["跨资源判断失去共同基准"]
    V2 -.->|"同一进程位置唯一"| Y["层级即事实"]
```

上图想表达的是，v1 的问题不在功能缺失，而在同一进程在不同树上的位置可以不同，于是任何跨资源的判断都失去共同基准，v2 并没有变得更强大，它只是把基准收成了一个。

```bash
# 判断节点跑在哪一代 cgroup 上
$ stat -fc %T /sys/fs/cgroup
cgroup2fs

# 查看一个进程的归属，0:: 开头的这一行就是 cgroup v2 的路径
$ cat /proc/$(pgrep -f nginx | head -1)/cgroup
0::/system.slice/nginx.service

# 手工在 v2 上建一棵子树并启用 memory 控制器
$ mkdir /sys/fs/cgroup/demo
$ echo "+memory" > /sys/fs/cgroup/cgroup.subtree_control
$ echo $$ > /sys/fs/cgroup/demo/cgroup.procs
```

这段命令里最关键的是 `cgroup.subtree_control` 的顺序，控制器必须由父节点先写进 `subtree_control`，子节点才能看到对应的接口文件，一个控制器不能在子树上凭空出现，这也是很多「配置写了不生效」现场的根因。

v2 还带来了三条硬约束，第一条是自顶向下分发，越靠近根的约束越不可被绕过，容器内即便有 root 权限也无法解除父层给它设定的上限；第二条是内部进程约束，非根 cgroup 只有在自身没有进程时才能把域控制器继续向下分发。

第三条是命名空间带来的视图截断，容器通常带着 cgroup 命名空间启动，`/sys/fs/cgroup` 挂载的是它自己的 cgroup 根，因此在容器里看到的 `memory.max` 是容器这一层的值，看不到 Pod 层与节点层，这条约束是后面「账本错位」问题的物理来源。

很多「控制器开了却不生效」的现场都出在内部进程约束这一步，给一个已经有进程的 cgroup 开 memory 控制器，标准动作是先把进程挪进子 cgroup，再写 `subtree_control`，否则内核会拒绝启用；容器运行时之所以能正常设置限制，正是因为它在创建容器 cgroup 时就完成了这套顺序。

v2 的委托模型也建立在这套层级上，运行时把某个子树的写权限交给容器或普通用户，对方可以在里面继续建子 cgroup、迁移进程、写限制，但父层设定的上限不可被绕过，这也是容器内即便有 root 权限也改不动宿主限制的原因。

判断一个集群跑在哪一代上，除了 `stat -fc %T /sys/fs/cgroup` 返回 `cgroup2fs` 之外，还可以看根目录下是否直接平铺着 `memory.max` 与 `cgroup.controllers`，v1 则会有 `/sys/fs/cgroup/memory/` 这样的子目录。

Kubernetes 对 cgroup v2 的完整支持在 1.25 转 GA，1.31 起把 cgroup v1 放入维护模式，到了 1.35，kubelet 的 `failCgroupV1` 默认开启，仍停留在 v1 的节点会在 kubelet 启动时直接失败，这个演进方向决定了新特性只会做在 v2 上。

所以在今天的节点上排查容器内存，第一眼就该确认接口是 `memory.max` 还是 `memory.limit_in_bytes`，混用 v1 时代的公式与经验，最常见的错误就是把 `memory.memsw.limit_in_bytes` 的算术关系直接搬到 v2，而 v2 里根本不存在这个文件。

把范围收窄一下，本文只讨论 memory 控制器，CPU 带宽、I/O 权重与 cpuset 绑定属于另外的控制器，它们的共同框架可以看 [[云原生/容器运行时与镜像原理/02 资源约束与压力感知——从 Cgroups v1 到 Cgroups v2 统一层级与 PSI|资源约束与压力感知]] 那一篇；全局 OOM 的受害者选择算法只在区分容器级与节点级 OOM 时引用。

那么，容器内存的账本里到底记了些什么呢？我们先把 v1 时代的旧账翻开，再看 v2 用一本什么样的新账把它替换掉。

## 记账：memory.current 到底记了什么

v1 内存控制器最容易被误解的地方，是它有「两本账」：`memory.limit_in_bytes` 约束物理内存用量，`memory.memsw.limit_in_bytes` 约束物理内存加 swap 的合计，两者的关系不是并列而是包含，swap 的实际上限等于 `memory.memsw.limit_in_bytes - limit_in_bytes`。

这个设计有其道理，v1 的换出在记账上不是释放内存，而是把一笔账从内存计数器挪到 swap 计数器，memsw 合计不变，因此单看内存账本，一个疯狂换出的容器可以永远不超 `limit_in_bytes`，却把整台机器的 swap 吃干。

内核文档举过一个很直白的例子，一台有 4G swap 的机器，某个任务在 2G 内存限制下误申请了 6G，它会毫不犹豫地吃光全部 swap，把 memsw 上限设成 3G，这个误申请就只能撞墙，撞上之后该 cgroup 再做换出已经没有意义，内核转而丢弃文件缓存。

v1 时代还要注意 swap 记账是否真的开着，很多发行版默认并未启用 swap accounting，需要启动参数显式打开，在这种节点上 `memory.memsw.*` 形同虚设，你设了值也约束不到任何东西，这就解释了为什么同一份配置在老机器上管用、换一批机器就失灵。

v1 的另外几个接口也大多成了历史，`memory.use_hierarchy` 已经废弃，层级记账是默认行为且不允许关闭，向它写 1 只为兼容旧脚本，写 0 会被拒绝并在 dmesg 里留下抱怨；`memory.soft_limit_in_bytes` 写入无效，读回恒为最大值；`memory.oom_control` 同样标记废弃。

`memory.usage_in_bytes` 的文档写得很坦率，为了性能它不保证精确，是一个「模糊值」，需要精确数字时应该去读 `memory.stat` 里的 `rss` 与 `cache`，因为计数器采用批量更新，读数与真实用量之间存在时间窗。

v2 把 v1 的两本账合并成一个主计数器，`memory.current` 表示本级及全部后代当前占用的内存总量，单位是字节，swap 单独用 `memory.swap.current` 表示，两个数字合起来才对应 v1 的 memsw 用量，这个拆分比 v1 的包含关系更清晰。

`memory.current` 覆盖的对象有三类，用户态内存包括匿名页与页缓存，内核数据结构包括 dentry、inode、内核栈、页表、percpu 与 vmalloc，TCP socket 缓冲区也在其中，内核文档用「虽然不完全严密，但主要的内存使用都被追踪」来描述这种覆盖度。

这句限定词很重要，它承认记账是有缝的，而缝隙正是「账对不上」的一部分来源，比如被 `mlock` 锁住的页、驱动单独管理的显存与 DMA 内存、部分内核分配，它们要么记在别处，要么在特定条件下才进入 memcg 账本。

在 6.x 上还有一个容易忽略的细节，大页池本身的空闲页并不属于任何 cgroup，只有真正被某个进程使用时才可能记到账上，而且要先在挂载 cgroup2 时打开 `memory_hugetlb_accounting`，否则 hugetlb 用量不进 `memory.current`，只在 `memory.stat` 的 `hugetlb` 项里出现。

v2 的 `memory.stat` 是一个平铺的键值文件，键的顺序不保证稳定，取值必须按键查而不是按行号查，诊断容器内存时值得先看的是 `anon`、`file`、`kernel`、`sock`、`shmem`、`file_dirty`、`file_writeback` 与 `inactive_file` 这几项。

`memory.stat` 里的统计项都是层级合计，包含所有后代，和 `memory.current` 的口径一致，只有 `memory.events.local` 与 `memory.numa_stat` 里显式标出的 local 字段才只统计本级，读的时候要确认自己拿的是合计还是本级。

更完整地看，`memory.stat` 还给出 `pgscan`、`pgsteal`、`pgfault`、`pgmajfault`、`workingset_refault_file`、`anon_thp`、`file_thp` 与 `shmem_thp` 等计数，前者回答回收器扫了多少页、回收了多少页，后者回答缺页与工作集被反复打穿的次数，以及透明大页在容器账本里的占比。

读这些计数时要看增量而不是绝对值，`pgscan_direct` 持续增长说明容器正在频繁直接回收，`workingset_refault_file` 持续增长说明缓存被反复驱逐又重新读入，`pgmajfault` 增长说明缺页需要走 I/O，这三者连起来能把「内存紧张」拆成可行动的证据。

这里最容易踩的坑是 `file` 的口径，`file` 记的是文件系统缓存，包括 tmpfs 与共享内存，`shmem` 是其中被 swap 支撑的那一部分，而 `inactive_file` 只是 LRU 状态里的不活跃文件页，这三个数并不等价，也不能互相替代。

更细的一点是，shmem 虽然记在 `file` 里，它们在回收链表上却挂在匿名页的 LRU 上，内核文档明确写着 `inactive_anon` 与 `active_anon` 包含 swap-backed 的内存，所以 `working set = memory.current - inactive_file` 这个公式并不会把 shmem 扣掉。

这解释了一个经典现场：容器里往 `/dev/shm` 写了几 GB 文件，`memory.current` 一路上涨，`file` 占了大头，可 `inactive_file` 很小，监控上看起来全是「缓存应该可以丢」，回收器却丢不掉，最后容器撞上 `memory.max` 被 OOM 杀掉。

另一个经典现场是「读文件把容器读满」，一个每小时执行一次的索引预热脚本顺序读取 6GB 索引文件，第一次执行时 `memory.current` 从 900Mi 爬到 2.9Gi，随后趋于平稳，服务没有异常，因为干净的文件页在接近上限时被回收换成了新的缓存。

第二天凌晨服务被杀，是因为预热脚本与业务流量峰值撞在一起，回收丢弃缓存的速率短时间跟不上读文件的速率，同时业务侧匿名内存在增长，页面来不及回收，charge 撞上上限；如果只盯 `memory.current`，这个案例的结论只会是「它确实涨到了 3Gi」。

真正有用的结论藏在 `memory.stat` 里，`file` 项占了 2Gi 以上，`anon` 只有 700Mi，`file_dirty` 很小，`inactive_file` 很大，说明被杀时容器账上大部分是「随时可以丢、但丢得不够快」的缓存，而不是「丢了也没用」的匿名内存。

针对性的修法不是加 limit，而是给预热脚本加 `posix_fadvise(POSIX_FADV_DONTNEED)` 或者把它移出主容器，加 limit 只是把撞墙时间往后推了十分钟，这个判断依赖的是把总量拆成可回收与不可回收两堆，而不是盯着一个 total。

memcg 里的文件页还有一个归属问题，v1 时代的答案是首次触碰记账，谁先把文件页读进来，这页就记在谁的账上，另一个 cgroup 后续读同一个文件命中缓存时不会被记账，等于搭了便车。

v2 没有发明一个通用的重新记账机制，内核文档承认一块内存区域可能被属于不同 cgroup 的进程使用，它会被记到哪个 cgroup 是不确定的，但随着时间推移，它倾向于落到那个内存额度宽裕、回收压力小的 cgroup 上。

工程上的建议也随之而来，如果某个 cgroup 扫过大量会被其他 cgroup 反复访问的内存，应该用 `posix_fadvise(POSIX_FADV_DONTNEED)` 主动放弃这些页的归属，避免它替邻居背账；把「v2 已经让共享缓存重新记账变公平」当成事实去设计容量，会在多容器共享大文件的场景里踩空。

容器监控里还有一个比 `memory.current` 更贴近内核判定口径的指标，也就是 working set，它的定义是 `memory.current` 减去 `inactive_file`，减去的那部分是已经被 LRU 判定为不活跃、下一次回收就会优先丢弃的缓存。

**working set 比 current 更接近内核的判定口径，因为前者扣掉了随时可以丢弃的不活跃缓存。** 当 `current` 贴着上限而 working set 只有一半时，容器其实还有很大的回旋余地；反过来，`current` 只有上限的七成而 working set 已经接近上限时，容器实际上已经在悬崖边上。

把 `memory.current` 与 `memory.stat` 放在一起看，还需要注意 `memory.peak` 这个 5.19 之后提供的文件，它记录 cgroup 自创建或上次重置以来的最高用量，写任意非空字符串会把基线重置为当前用量，对排查「事后读数低于判定时刻」的现场非常关键。**memory.current 记录的是账本总量，而不是撞墙时还能回收的余量。**

```bash
$ cat /sys/fs/cgroup/kubepods.slice/.../memory.stat | \
    grep -E '^(anon|file|shmem|kernel|sock|file_dirty|file_writeback|inactive_file|active_file) '
anon 734003200
file 2147483648
shmem 33554432
kernel 125829120
sock 4194304
file_dirty 4194304
file_writeback 0
inactive_file 1879048192
active_file 268435456
```

这段输出里 `anon` 约 700Mi，`file` 约 2Gi，`shmem` 约 32Mi，`inactive_file` 约 1.75Gi，用 `current` 减去 `inactive_file` 得到的 working set 才真正接近「撞墙时需要回收器动手」的量，`kernel` 与 `sock` 则是不可换出的内核侧占用。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["memory.current：本级加后代的账本总量"] --> B["用户态内存"]
    A --> C["内核侧内存"]
    B --> D["匿名页 anon<br/>挂在匿名 LRU，有 swap 才能外移"]
    B --> E["文件页 file<br/>包含 tmpfs 与 shmem"]
    E --> F["干净不活跃 inactive_file<br/>回收时可以直接丢弃"]
    E --> G["活跃页与脏页<br/>丢弃前需要回写或降级"]
    E --> H["shmem 与 tmpfs<br/>记在 file 但挂在匿名 LRU"]
    C --> I["kernel：栈、页表、slab、percpu、vmalloc"]
    C --> J["sock：socket 缓冲区"]
    F -.-> K["working set = current - inactive_file"]
```

如上图所示，`memory.current` 里真正「随时可以还」的只有干净不活跃文件页那一小块，shmem 虽然记在 `file` 里，回收时却要按匿名页的规则处理，kernel 与 sock 几乎不可回收，理解这张账本结构，是读懂后面所有限制语义的前提。

## 四档语义：min、low、high、max 各管什么

理解了账本，我们再看限制本身，cgroup v2 给内存控制器配的是四档语义而不是一个上限：`memory.min` 是硬保护，`memory.low` 是软保护，`memory.high` 是节流线，`memory.max` 是硬上限，四者之外还有 swap 侧的 `memory.swap.high` 与 `memory.swap.max`。

把四档摊在一条用量轴上会直观得多，左侧两档管「别动我」，右侧两档管「别超我」，swap 上限则是悬在匿名页头顶的另一块天花板，接下来我们一档一档拆开。

`memory.min` 的语义很硬，当 cgroup 的用量处于有效 min 边界之内时，这些内存在任何情况下都不会被回收；如果系统里已经没有未受保护的可回收内存，内核不会去动受保护的页，而是直接调用 OOM 杀手。

这句话的后半段是很多人忽略的部分，min 不是「优先保留」，而是「宁杀不放」，把关键服务的 min 设得很足，等于向内核声明缺内存的时候请去杀别人；如果所有人都这么声明，缺内存的时候就只能互相杀，所以内核文档对 min 的超额比 low 更严厉。

`memory.low` 的语气软得多，当用量处于有效 low 边界之内时，只要系统里还有未受保护的可回收内存，这些页就不会被回收，注意状语的位置，「只要还有别的东西可以回收」是前置条件，条件不成立时受 low 保护的页照样被回收，只是回收顺序靠后。

**memory.min 保护的是「宁杀不放」，memory.low 保护的是「有余粮才守约」。** 这个差别决定了 min 的总量必须严格控制，而 low 可以拿来表达优先权，两者用反了，轻则保护形同虚设，重则把整台机器拖进 OOM 循环。

两档保护还有一个共同的细节，用量超过有效边界后，回收按超出比例逐步加压，并未一刀切，略超一点的 cgroup 承受的回收压力小，超得多的承受的压力大，这个设计避免了「刚好越过边界就雪崩」的悬崖效应。

保护值不是绝对的，它相对于本次回收的目标生效，可能是某个 `memory.max`、一次主动 `memory.reclaim`，也可能是根 cgroup 发起的全局回收；而且有效边界会被祖先的配置封顶，如果父 cgroup 只允许 1Gi 的保护，子 cgroup 即便各自写了 2Gi 的 min，能拿到的也只是按用量比例分配的那 1Gi。

v2 为此提供了一个挂载选项 `memory_recursiveprot`，语义是把 min 与 low 递归应用到整棵子树，让子树之间可以互相保护同时保留子树内部的自由竞争，内核文档评价它本该是默认行为，之所以做成选项是为了不破坏依赖旧语义的存量配置。

`memory.events` 里的 `low` 计数并不表示「low 被用到了」，它记录的是「这个 cgroup 明明处于 low 保护边界之内，却仍然被回收了」，计数增长通常说明 low 边界被超额承诺了，这也是验证保护是否真的生效的唯一手段。

`memory.high` 的默认值是 max，也就是默认不启用，一旦设置，越过这条线的进程会遭遇两件事：一是被施加「重回收压力」，内核以更高优先级对该 cgroup 做直接回收；二是被节流，分配路径上插入一段与超出量成比例的惩罚性延迟。

用伪代码描述这条路径会更清楚，这里的顺序是机制示意，不是内核源码逐行对照。

```text
charge(page, memcg):
    if usage + page > high:
        reclaim(memcg, 高强度)          # 先尽量还，别急着罚
        if usage 仍然高于 high:
            sleep(与超出量成正比的时长)   # 惩罚性节流，可被致命信号打断
    if usage + page > max:
        reclaim(memcg, 极限)            # 回收不到就进入 OOM 判定
        if 仍然不足:
            memcg_oom(memcg)            # 在本 cgroup 范围内挑受害者
```

这段伪代码里有三个要点，high 的处置发生在 max 之前，它是减速带而不是墙；节流时长随超出量增长，超得越多罚得越久，形成负反馈；节流可以被致命信号打断，进程如果收到上层判死会从睡眠中醒来并退出，所以现场经常表现为「变慢然后退出」而不是「被内核杀死」。

内核文档对 high 的定位写得很清楚，越过 high 永远不会调用 OOM 杀手，它的适用场景是有外部进程在监控这个 cgroup 并据此缓解压力，把 high 当成立即生效的上限，是配置层面第二常见的错误，第一常见是不设 high。

**memory.high 是减速带而不是墙，它把 OOM 换成变慢，却不保证一定拦住。** 在极端情况下用量可以越过 high，因为 high 不负责拦截，只负责减速，当分配速度快过回收速度时，越过 high 是必然的，越过的幅度取决于负载的激进程度。

`memory.max` 是唯一的硬上限，它的语义是用量达到这条线且无法降低时，内核在本 cgroup 范围内调用 OOM 杀手，内核文档同时给了一句关键的限定，在某些情况下用量可以暂时越过上限，因为 charge 路径允许延迟记账。

`memory.max` 还有一条来自较新内核的行为值得记住，以 `O_NONBLOCK` 打开限额文件时，写限额可以绕过同步回收与 OOM 击杀，让下一次 charge 去承担回收与节流，这让管理进程在调整限制时不必替目标 cgroup 付 CPU，但也意味着调小限额不会立刻生效。

`memory.oom.group` 决定这个 cgroup 被 OOM 杀手视为一个不可分割的工作负载还是一个逐进程处置的集合，默认是 0；设为 1 之后，cgroup 内包含后代的所有任务要么一起被杀，要么一个都不杀，但 `oom_score_adj` 为 -1000 的任务仍然例外。

这里需要明确的是，cgroup OOM 的范围严格受限，在某个 cgroup 内触发的 OOM 不会去杀这个 cgroup 之外的进程，无论祖先 cgroup 的 `memory.oom.group` 怎么设置，这是容器隔离承诺的核心部分，一个容器的内存问题不会直接变成邻居的死亡通知。

swap 侧对应的两档是 `memory.swap.high` 与 `memory.swap.max`，前者是交给用户态实现自定义 OOM 流程的信号，内核文档把它称为「有去无回的点」，健康的负载不该撞上它；要限制日常换出用 `swap.max`，要限制内存本身用 `memory.max`。

`memory.swap.events` 的 `max` 记录 swap 用量即将越界的次数，`fail` 记录 swap 分配失败的次数，`fail` 增长说明匿名页已经无路可走，这是「内存没满但无处可去」的直接证据，下一节讲 OOMKilled 成因时还会回到这个计数。

`memory.swap.current` 与 `memory.swap.peak` 的口径与内存侧对称，它们记录本级及后代的 swap 用量与峰值，`memory.swap.events` 则给出 high、max 与 fail 三个计数；把 swap 侧的三本账与内存侧并排看，才能判断一个容器是在用 swap 换内存，还是根本没有外移通道。

`memory.numa_stat` 把内存用量按 NUMA 节点拆开，给出 total、file、anon 与 unevictable 各节点页数，容器在跨节点调度时可能出现总账没满但某个节点已经吃紧的情况，这时单看 `memory.current` 会漏掉 NUMA 维度的不均衡。

```bash
# 在 v2 上创建子 cgroup 并启用 memory 控制器
$ mkdir /sys/fs/cgroup/app
$ echo "+memory" > /sys/fs/cgroup/cgroup.subtree_control

# 四档保护与限制，单位都是字节，也可以写 max 表示不限制
$ echo 256M > /sys/fs/cgroup/app/memory.min
$ echo 512M > /sys/fs/cgroup/app/memory.low
$ echo 800M > /sys/fs/cgroup/app/memory.high
$ echo 1G   > /sys/fs/cgroup/app/memory.max
$ echo 0    > /sys/fs/cgroup/app/memory.swap.max

# 读回生效值与事件计数
$ cat /sys/fs/cgroup/app/memory.events
low 0
high 12
max 3
oom 1
oom_kill 1
```

这段输出里 `high` 涨了 12 次说明节流线在起作用，`max` 涨了 3 次说明贴到了硬上限边缘，`oom` 与 `oom_kill` 各涨 1 次说明真的进入了判定并死了一个进程，读 `memory.events` 时要把这几个计数连起来看，而不是只看某一个。

swap 侧还有一个容易混淆的文件 `memory.swap.high`，它越过后所有分配都会被限速，是留给用户态做自定义 OOM 的，不是日常调换出量的旋钮，把它当成 swap 限额来设，会让负载在还没到 `swap.max` 时就被卡住。

除了四档限制，v2 还提供了主动回收接口 `memory.reclaim`，往它写一个大小就会在这个 cgroup 上触发一次主动回收，例如 `echo 1G > memory.reclaim`，它支持嵌套键 `swappiness` 来指定这次回收的匿名页与文件页倾向，回收不足时返回 `EAGAIN`。

内核文档特别提醒，主动回收触发的过程不代表这个 cgroup 正在承受内存压力，因此由它触发的 socket 内存平衡不会生效，网络层也不会因此调整发送节奏，这也意味着 `memory.reclaim` 是用来治理的，不是用来做压力观测的。

压力观测归 PSI 管，`memory.pressure` 给出这个 cgroup 的 `some` 与 `full` 两组数字，`some` 表示至少有一个任务因为内存回收而停顿的时间占比，`full` 表示所有非空闲任务都被内存回收卡住的时间占比，每组都有 avg10、avg60、avg300 与累计微秒 total。

PSI 与 `memory.events` 的分工很清楚，events 回答「哪一档被触发了多少次」，PSI 回答「进程等待内存的时间有多长」，CPU 使用率不高而延迟上升、`high` 在涨、`some` 抬升而 `full` 不高，是节流型故障的典型三件套。

| 档位 | 语义 | 默认值 | 触发事件 | 常见误用 |
| :--- | :--- | :--- | :--- | :--- |
| memory.min | 硬保护，边界内绝不回收 | 0 | low 可反映保护超额 | 把 min 设成等于 max |
| memory.low | 软保护，有未保护内存就不动 | 0 | low 增长说明承诺超额 | 保护总量超过节点可回收量 |
| memory.high | 节流线，重回收并限速延迟 | max | high 累计触发次数 | 当成立即生效的上限 |
| memory.max | 硬上限，回收失败触发 memcg OOM | max | max、oom、oom_kill | 只设 max 不设缓冲带 |
| memory.swap.max | swap 用量硬上限 | max | swap.events.max 与 fail | 当成内存上限来设 |
| memory.swap.high | swap 节流线，用户态 OOM 信号 | max | swap.events.high | 当成日常换出旋钮 |

这张表最需要记住的是默认值这一列，`memory.high`、`memory.max`、`memory.swap.max` 与 `memory.swap.high` 默认都是 max，只有 `memory.min` 与 `memory.low` 默认是 0，所以一个没有显式配置的容器实际上只有「正常」与「被杀」两种状态，中间没有缓冲带。

Kubernetes 原生能表达的内存语义比很多人以为的窄，`resources.limits.memory` 落到容器级 `memory.max`，requests 影响调度与 QoS 分级、默认不直接写进 cgroup 限制，swap 在默认配置下被压到接近 0，`memory.high` 默认不写，Pod 级资源需要显式开启且只支持 v2 节点。

KEP-2570 的 Memory QoS 提案曾计划在 1.28 转 Beta，后来因为内核 5.9 之前 `memory.high` 的 livelock 问题被取消，后续在 1.36 重新以 Alpha 推进、1.37 转 Beta，但 `memoryThrottlingFactor` 默认是 nil，不显式设置就不会给容器写 `memory.high`。

这一点非常关键，在一个默认配置的集群里，你以为的四档语义实际只有 max 一档在工作，要让 high 生效，得在 kubelet 侧显式配置节流因子，或者用 systemd slice 与 cgroup 目录手工写入，仅靠 Pod 的 requests 与 limits 是拿不到节流保护的。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    Z["用量 0"] --> A["memory.min<br/>硬保护：边界内绝不回收"]
    A --> B["memory.low<br/>软保护：有未保护内存就不动"]
    B --> C["memory.high<br/>节流线：减速回收，不杀进程"]
    C --> D["memory.max<br/>硬上限：回收失败即 memcg OOM"]
    D --> E["memory.swap.max<br/>匿名页外移的额度"]
    classDef prot fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef limit fill:#44475a,stroke:#ff5555,color:#f8f8f2
    class A,B prot
    class C,D,E limit
```

如上图所示，四档语义沿着一条用量轴排开，min 与 low 保护的是「已经拿到的部分」，high 与 max 约束的是「还想再拿的部分」，而 swap.max 决定匿名页在内存之外还能走多远，任何一档被误解，都会在故障现场变成一次归因错误。

## 回收与回写：撞墙时内核先做什么

把档位放回分配路径，就能看清容器撞墙时内核的动作顺序，匿名页在缺页处理时记账，文件页在被加入页缓存时记账，内核对象在分配时记账，socket 缓冲区在发送队列增长时记账，取消记账对应释放、换出或从页缓存移除。

每条 charge 路径最终都会落到同一个判断，本级用量加上这一页是否越过 high 或 max，越过 high 时进入重回收与节流，越过 max 时进入直接回收与 OOM 判定，这就是前面伪代码描述的那条主干。

**容器 OOM 不是分配失败，而是分配瞬间用量触碰硬上限、回收不成功之后挑一个受害者。** 内核文档的说法是，在默认配置下常规的 0 阶分配总是成功，除非 OOM 选中了当前任务，也就是说内核选择的不是「让这次分配失败」，而是「杀掉某个进程把内存腾出来，然后让分配成功」。

这也解释了为什么容器里的应用几乎不会收到 ENOMEM，它只会突然消失，大量 OOM 现场的日志里没有任何异常栈，因为进程没有机会写日志，它的下一次内存访问就变成了别人的内存。

不是所有分配都有资格触发 OOM，内核文档明确说明有些类型的分配不会调用 OOM 杀手，调用方可以换一种方式重试、可以返回用户态一个 ENOMEM、也可以在预读这类场景里静默忽略，真正一定触发 OOM 的是常规的 0 阶分配。

回收的第一步是找可回收的页，每个 memcg 在每个 NUMA 节点上都有自己的 LRU 链表，`memory.max` 撞墙时内核扫描的是这个 cgroup 自己的 LRU，而不是整机 LRU，扫描与回收的统计体现在 `memory.stat` 的 `pgscan_direct`、`pgsteal_direct`、`pgscan_kswapd` 这些计数里。

扫描时先碰到的往往是干净的文件页，它们可以直接从页缓存摘掉、把页帧还给伙伴系统，成本只是一次纯内存操作，所以容器里缓存型的内存增长通常在接近上限时会被压平，这也是「读文件读满」案例第一天看似平稳的原因。

真正麻烦的是脏页与匿名页，脏页必须先写回磁盘才能释放，匿名页在没有 swap 或者 swap 额度用尽时必须留在内存里，回收器遇到它们时要么等 I/O，要么放弃，于是回收速率被设备与 swap 配置牢牢卡住。

**回收遇到脏页时必须先回写再释放，写回速度决定了回收速度，也决定了延迟与 OOM 的先后。** 一个容器如果不断写入大文件又把 `memory.max` 贴着用量设，脏页占比一高，回收就会一边等 writeback 一边被分配线程追赶，最后 charge 撞上限。

`memory.stat` 里的 `file_dirty` 记录被修改但还没写回的文件缓存，`file_writeback` 记录正在写回的页，这两个数在容器内存贴顶且延迟抖动时比 `file` 更有诊断价值，`file_dirty` 持续偏高说明回收会频繁触发同步写回。

从 Linux 4.2 开始，cgroup writeback 让脏页的回写可以归属到产生它的 memcg，回写线程与 BDI 的统计也按 memcg 记账，这样容器的脏页不会完全躲在宿主机全局脏页额度后面，但全局的 `vm.dirty_background_ratio`、`vm.dirty_ratio` 与 `vm.dirty_bytes` 仍然在起作用。

也就是说，容器里的写入先受全局脏页阈值约束，再受自身 `memory.max` 或 `memory.high` 的回收约束，两套阈值之间如果差距过大，会出现宿主机还在慢慢回写、容器已经因为脏页回收不动而 OOM 的错位，排查时要把 `/proc/meminfo` 的 `Dirty` 与 `Writeback` 和容器的 `file_dirty` 一起看。

全局回收与 memcg 回收的关系也值得记清楚，kswapd 按节点水位在后台工作，它会遍历 memcg 做有选择的回收；而某个容器撞上 `memory.high` 或 `memory.max` 时，回收发生在该容器分配页的上下文里，是同步的直接回收，延迟直接由业务线程承担。

这就是为什么「容器内存限制」会把宿主机内存压力转成某个容器的延迟问题，一个容器的直接回收不会去动邻居的页，它只能在自己的 LRU 里找，找不到就走 OOM，邻居即使还有大量空闲页也帮不上忙。

`memory.high` 的节流正是基于这条直接回收路径，内核在 charge 时发现越线，先做高强度回收，再按超出量计算一个可被信号打断的睡眠，让进程短暂让出 CPU，给回收器与外部管理面争取时间，这个睡眠不是阻塞状态，收到 SIGKILL 会醒来退出。

从 4.2 到 6.x，回收器还有一层与工作集有关的统计，`workingset_refault_file` 与 `workingset_refault_anon` 记录被回收掉的页又被重新访问的次数，这个计数衡量的是回收的后悔程度，一个页刚被回收就又被访问，说明这次回收除了带来一次 I/O 什么都没换来。

用 refault 可以近似反推工作集，在一次稳定的采样窗口内，若 refault 对应的页量与当前缓存量相当，说明整个缓存都在被反复打穿，工作集已经超出可用容量；若 refault 只占缓存的一小部分，说明回收主要发生在冷数据上，容量是够的。

主动回收接口 `memory.reclaim` 把回收的时机交回给用户态，运维或控制器可以在容器到达 `memory.max` 之前先回收一批缓存，再把内存让给即将到来的峰值，它支持 `swappiness` 嵌套键，回收不足时返回 `EAGAIN`，适合做优雅降级而不是救火。

```bash
# 在容器到达上限前主动回收 512MB，并指定回收时更偏向匿名页
$ echo "512M swappiness=max" > /sys/fs/cgroup/.../memory.reclaim
```

这条命令把回收时机从「撞墙时被动触发」挪到了「用户态判断要涨之前主动触发」，它不会让容器显得有内存压力，也不改变 `memory.events` 的计数，回收量不足时写入返回 `EAGAIN`，调用方要据此决定是否继续或放大限制。

每个 memcg 在每个节点上维护自己的 LRU，意味着两个容器即使在同一节点上，回收也不会直接去动对方的页，除非触发的是全局回收；这是容器内存隔离的根基，也是「邻居还有很多空闲内存但我还是被杀」这类现场的合理解释。

PSI 则把等待内存的时间量化出来，`memory.pressure` 的 `some` 与 `full` 按 10 秒、60 秒、300 秒给出平均值，`total` 给出累计微秒数，用户态可以配合阈值与 `poll()` 做告警、驱逐或者自定义 OOM 策略，systemd-oomd 之类的组件走的就是这条思路。**memory.events 告诉你哪一档被触发，PSI 告诉你进程为内存等了多久，两者缺一不可。**

需要区分 PSI 与 events 的用途，events 是档位的计数器，适合事后归因，PSI 是停顿的时间占比，适合事前预警，两者不能互相替代；只配了 max 的容器，PSI 的 `full` 往往在接近 OOM 时才会明显抬升，而 `some` 可能早就开始增长。

把这一节的路径连成一条链，就是分配进来先 charge，越过 high 先重回收再节流，越过 max 对自身 LRU 做直接回收，干净页直接丢弃，脏页等回写，回收失败进入 memcg OOM 判定，选中受害者后发 SIGKILL，页释放后分配重试通常成功。

```bash
# 容器内的 PSI 读数：some 与 full 各自给出 avg10、avg60、avg300 与累计微秒
$ cat /sys/fs/cgroup/kubepods.slice/.../memory.pressure
some avg10=12.40 avg60=8.10 avg300=5.30 total=184329000
full avg10=3.20 avg60=1.90 avg300=0.80 total=42117000

# 档位与死亡事实
$ cat /sys/fs/cgroup/kubepods.slice/.../memory.events
low 0
high 128
max 7
oom 3
oom_kill 2
oom_group_kill 0
```

上面这组读数讲了一个很具体的故事，`high` 累计 128 次、`max` 7 次、`oom` 3 次、`oom_kill` 2 次，说明这个容器长期在节流线附近被减速，已经走到过硬上限边缘并真的死了两个进程；如果只看到 `high` 增长就以为只是「有点慢」，就会漏掉后面几次 OOM。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["进程缺页或内核分配"] --> B["charge 进入本级 memcg"]
    B --> C{"用量是否越过 high"}
    C -->|"是"| D["高强度直接回收加按超出量节流"]
    C -->|"否"| E{"用量是否触及 max"}
    D --> E
    E -->|"否"| F["记账成功，分配继续"]
    E -->|"是"| G["对 cgroup 自身的 LRU 做直接回收"]
    G --> H{"可回收页是否足够"}
    H -->|"干净文件页"| I["直接丢弃，回收成功"]
    H -->|"脏页"| J["等 writeback 完成后释放"]
    H -->|"匿名页且无 swap"| K["回收不到，进入 memcg OOM 判定"]
    I --> F
    J --> F
    K --> L["按评分挑选受害者并发送 SIGKILL"]
    L --> M["进程退出释放页面，分配重试"]
```

如上图所示，容器撞墙之后的每一步都有明确的先后顺序，high 在 max 之前、回收在 OOM 之前、干净页在脏页与匿名页之前，理解这条顺序，就能明白为什么「看起来离 max 还有距离」也可能被杀，以及为什么脏页与 swap 配置会让回收在最后一步才失败。

## 为什么没超 limit 仍然 OOMKilled

现在回到开篇那次「没超 limit 却被杀」的现场，有了档位、账本与时刻三个维度，我们可以把常见成因逐条拆开，每条都给出可检验的证据与下一步动作。

第一个成因是超的是 `memory.swap.max` 而不是 `memory.max`，v2 把内存与 swap 拆成两个计数器，`memory.max` 只管内存，`memory.swap.max` 只管 swap，当 swap 上限很小甚至为 0 时，容器的匿名页被钉死在内存里。

回收器这时可以把缓存丢掉，却无法把匿名页挪到 swap，回收的可用余量只剩文件页，文件页一旦被压到极低，charge 就会在「看起来离 max 还有距离」的时刻走进 OOM 路径，而击杀之后读到的 `memory.current` 自然低于 max。

判据是读 `memory.swap.current` 与 `memory.swap.max`，再读 `memory.swap.events` 的 `max` 与 `fail` 字段，`fail` 增长说明匿名页已经无路可走，这是「内存没满但无处可去」的直接证据；v1 上的等价物是 `memory.memsw.limit_in_bytes`。

第二个成因是层级错位，Kubernetes 的 cgroup 至少有 Pod 层与容器层两级，v2 里每一级的 `memory.current` 都是本级加后代的合计，而每一级的 `memory.max` 只约束本级子树，你比对的数字与你以为的层级，很可能不是一个。

三种具体的错位形态之一是比对对象错，拿 Pod 级合计去比容器级上限，Pod 里另一个容器吃掉了大头，被杀的却是这个簿记清白的容器，而它的自身账本在判定时刻其实已经贴顶，只是事后回落了。

形态之二是墙在更深一层，Kubernetes 只负责 Pod slice 与容器 scope 两级，容器内若还有更细的 cgroup，比如容器里又跑了一个 systemd 或者嵌套了第二层运行时，真正被写上限、真正撞墙的是最里层，`kubectl describe` 却只告诉你这个容器死了。

形态之三是账本随特性迁移，Pod 级资源启用之后，未单独设限的容器其生效上限来自 Pod 层，运行时会把这个值同步写进容器级 cgroup，此时读容器文件得到的数字已经不再对应 YAML 里那一行，按旧习惯解读必然错位。

判据是逐层读 `memory.events` 与 `memory.events.local`，看 `oom_kill` 的增长出现在哪一层，Pod 层 `events.local.oom_kill` 为 0 而 `events.oom_kill` 有增长，说明击杀全部发生在容器层，Pod 层只是汇总；同时要确认 Pod 级资源是否启用以及容器内是否存在嵌套 cgroup。

第三个成因是归因错误，进程确实「死了」，但杀死它的不是内核，而是它自己的健康检查、上游超时或者编排层的探针，`memory.high` 的节流让进程变慢，慢到 liveness 探针连续失败，kubelet 重启容器，在值班记录里这次重启很容易被写成「内存问题」甚至「OOM」。

判据非常干脆，看 `memory.events.oom_kill` 的增量，如果它纹丝不动而 `high` 在涨，那就不是内核杀的，再去看容器的终止原因与 kubelet 事件，通常能找到探针失败或应用自行退出的记录。

节流型故障往往伴随 `memory.pressure` 的 `some` 明显抬升而 `full` 不高，与真正的内存耗尽形态不同，后者 `full` 也会抬升；把 events 与 PSI 一起读，才能把「变慢」与「被杀」分开。

第四个成因是账本内容被低估，`memory.current` 覆盖的不只是匿名页与页缓存，还包括内核栈、页表、slab、percpu、vmalloc 以及单独列项的 socket 缓冲区，这些内存不可换出、回收代价高，在 `memory.stat` 里由 `kernel` 与 `sock` 体现。

对网络密集或文件密集的服务，这部分可以涨得相当可观，大量短连接留下的 socket 缓冲、遍历目录树撑大的 dentry 缓存、线程数增加带来的内核栈与页表开销，应用侧的 RSS 报表看不到这些，容器账本却在同步增长。

于是就会出现「应用说自己只用了 500Mi，容器却被判定超了 3Gi」的错位，判据是用 `memory.current` 减去 `anon` 与 `file`，差额若与 `kernel` 加 `sock` 大致相当，就说明账本里相当一部分在内核侧，这类问题靠调 limit 解决不了根因，得回到应用。

第五个成因是时间差，OOM 判定发生在 charge 的瞬间，采样发生在采样周期上，两者之间隔着一段足以让现场消失的时间，更关键的是被杀进程的页在退出时立刻释放，`memory.current` 会迅速回落，于是事后看到的曲线永远画不出那个峰值。

在 v1 上这条成因更容易成立，因为 `memory.usage_in_bytes` 文档明说它是模糊值，读数与真实用量之间存在时间窗；在 v2 上主计数器是精确的，但采样间隔、指标聚合的取点以及「事后读数」这三重延迟依然存在。

判据是看 `memory.peak` 与 `memory.events.max` 的增长，把应用日志、内核日志与监控采样的时间戳对齐到秒级，必要时用更短的采样周期复现一次；只有确认判定时刻真的越过上限，才能排除误判。

第六个成因不在容器账本里，而在节点上，容器进程确实被内核杀死了，但触发的是节点级 OOM 而不是容器级 OOM，节点内存耗尽时全局 OOM 杀手按整机评分挑受害者，一个恰好持有大量页缓存的容器很容易中选，kubelet 看到进程以信号 9 退出同样报 `OOMKilled`。

这种现场的判据在内核日志里，容器级 OOM 的日志会带上触发它的 memcg 路径与约束类型，节点级 OOM 没有这些标记，两种情况的处置方向完全相反，容器级要调 limit 或改应用，节点级要查是谁把节点吃满、kube-reserved 与 system-reserved 是否留够。

还有一个容易被归到第五个成因的细节是 tmpfs 与 shmem，往 `/dev/shm` 或 tmpfs 写文件会让 `memory.current` 与 `file` 一起涨，但这些页在回收链表上按匿名页管理，没有 swap 就挪不走，监控上看起来像缓存，行为上却更像匿名内存。

把七类成因放回三个维度里，swap 与层级属于档位错位，内核内存、tmpfs 与时间差属于账本错位，high 节流误读与节点级 OOM 则分别属于归因与范围错位；这样归类之后，排查顺序就有了明确的主线，而不是在几个指标之间来回跳。

还有一类现场是容器重启后问题消失，重启本身会把匿名页与页缓存清空，让 `memory.current` 回到低位，这并不证明原来的曲线是噪声，只说明原因可能是累积性增长或某次峰值，这类情况必须靠 `memory.peak` 与更短的采样窗口来还原。

| 成因 | 关键证据 | 与「没超 limit」的关系 | 下一步 |
| :--- | :--- | :--- | :--- |
| swap.max 撞顶 | swap.events.fail 增长，anon 占比高 | 内存账没满，匿名页无处外移 | 评估放开 swap 或降低匿名内存 |
| 子 cgroup 更小 | 逐层 events 显示击杀在容器层或更深 | 比对层级与实际判定层级不同 | 逐层核对 max 与 events |
| high 节流误读 | oom_kill 无增量，high 在涨 | 进程变慢后被探针杀死 | 查探针与超时，评估 high 位置 |
| 内核内存计入 | current 大于 anon 加 file，kernel 有量 | 账本里内核侧占比高 | 查连接池、线程数与 dentry |
| 时间差 | memory.peak 或 events.max 曾越界 | 看到的是事后读数 | 缩短采样并对齐时间戳 |
| 节点级 OOM | dmesg 无 memcg 路径，整机评分 | 触发者不在容器账本里 | 查节点内存与预留配置 |
| tmpfs 与 shmem | file 高但 inactive_file 小 | 看起来像缓存，实际不可丢 | 查 /dev/shm 与 tmpfs 用量 |

这张表的用法是自上而下逐条排除，先用 `oom_kill` 确认是不是内核杀的，再用 swap 与层级确认撞的是哪一堵墙，最后用 `stat` 与 `peak` 确认账本与时刻，七条都排除之后再考虑「确实是本级 max 被撞上」这个默认解释。

```bash
# 逐层看事件增量，区分本级与后代
$ cat /sys/fs/cgroup/kubepods.slice/.../memory.events.local

# 容器内的账本拆分
$ cat /sys/fs/cgroup/.../memory.stat | \
    grep -E '^(anon|file|shmem|kernel|sock|file_dirty|inactive_file) '

# 是否撞过 swap 上限
$ cat /sys/fs/cgroup/.../memory.swap.events

# 历史峰值与内核日志
$ cat /sys/fs/cgroup/.../memory.peak
$ dmesg -T | grep -iE 'memory cgroup out of memory|oom-kill'
```

这段序列的顺序不能乱，`events.local` 帮你确认层级，`memory.stat` 帮你把账本拆成 anon、file、shmem、kernel 与 sock 五堆，`swap.events` 帮你确认匿名页有没有外移通道，`memory.peak` 与 dmesg 帮你还原判定时刻与 OOM 范围。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["容器以 137 退出并标记 OOMKilled"] --> B{"memory.events.oom_kill 是否有增量"}
    B -->|"没有"| C["不是内核杀进程：查探针、超时与 high 节流"]
    B -->|"有"| D{"dmesg 是否带 memcg 路径"}
    D -->|"没有"| E["节点级 OOM：查整机内存与 reserved 配置"]
    D -->|"有"| F{"swap.events.fail 是否增长"}
    F -->|"是"| G["匿名页无外移通道：查 swap.max 与 anon"]
    F -->|"否"| H{"events.local 显示击杀在哪一层"}
    H -->|"祖先或更深层"| I["层级错位：逐层核对 max 与 events"]
    H -->|"本级"| J{"current 与 anon 加 file 的差额是否显著"}
    J -->|"显著"| K["内核内存与 sock 计入：查连接与线程"]
    J -->|"不显著"| L["查 memory.peak 还原判定时刻"]
```

如上图所示，七类成因可以被压缩成一棵判定树，第一问永远是 `oom_kill` 有没有增量，第二问是 dmesg 里有没有 memcg 路径，接下来的问题依次落到 swap、层级、账本结构与判定时刻上，按这棵树走一遍，绝大多数「没超 limit 却被杀」都能在一分钟内找到该看的那一层。

## 观测与治理：把四本账连起来

把前面几节收拢成一套可观测与治理的方法，核心是三本账加一个压力信号：`memory.current` 看账本总量，`memory.peak` 看历史峰值，`memory.stat` 看账本结构，`memory.events` 看档位与死亡事实，`memory.pressure` 看等待内存的时间占比。

在这几个指标里，我建议把 `memory.current` 与 working set 的差值，也就是可回收缓存，作为常规观测项，这个差值持续收窄是「容器即将撞墙」的早期信号，比等 current 贴顶要早得多，尤其是它还能解释为什么监控看起来没超限却被杀。

**OOMKilled 只是一个结果标签，它不告诉你撞的是哪一堵墙、哪一层账本、哪一个时刻。** 排查时要把标签拆成三问：档位看 `memory.events`，账本看 `memory.stat` 与层级，时刻看 `memory.peak`、采样时间与 dmesg。

配置上最忌讳的是只写 `memory.max`，那等于把容器内存治理成「正常」与「被杀」两档，中间没有缓冲带；要补上缓冲带，需要在 `memory.high` 上做文章，而 high 的代价是延迟毛刺，并且对内核版本与回收速率敏感。

high 与 max 之间留多少取决于业务对缓冲时间的需求，以 `memory.max` 为 2Gi 的服务为例，把 high 放在 max 的八成附近也就是 1.6Gi 左右，从 1.6Gi 到 2Gi 的 400Mi 按每秒几十兆的回收速率能提供十几秒缓冲，只够自动化的扩容与限流跑完一轮。

如果服务的基线用量已经接近 max 的九成，high 设在八成意味着它长期处于节流状态，延迟被持续拖累，这种形态说明 limit 本身偏小，调 high 只是掩盖问题；反过来，负载是陡峭尖峰时，缓冲带要更宽，或者干脆不在这个容器上靠 high 兜底。

保护档的预算约束比限制档更硬，因为保护是零和的，被 min 保护住的内存在全局回收动不了，一个 64Gi 的节点扣掉系统预留后约 56Gi 可供负载使用，把 min 的总预算控制在可回收量的两成以内，其余优先权用 low 表达，是一个能强制团队回答「全紧张时拿什么救场」的起点。

需要特别提醒一个反直觉的配置陷阱，Memory QoS 的 KEP 里记录过，当 Guaranteed Pod 的 `memory.min` 被设成等于 `memory.max` 时，内核无法回收该 cgroup 内的页缓存，容器撞到 max 时只能 OOM，所以页缓存占比高的服务要么给 limit 留出缓存余量，要么不要把 min 顶到 max。

`memory.swap.max` 的配置则是一个明确的方向选择，设为 0 意味着匿名页没有外移通道，回收余量只剩文件页，OOM 会更早到来；给一个显式配额意味着容器可以把 swap 当内存用，代价是换出风暴与 I/O 抖动，Kubernetes 默认不支持 swap，这个选择通常不交给单个 Pod。

`memory.oom.group` 在容器节点上通常被运行时配成 1，让容器作为一个不可分割的工作负载死去，避免主进程死了辅助进程变孤儿继续占内存；代价是一个小进程触发的 OOM 会带走整组，对进程间强依赖的容器这是正确的取舍。

落到工具上，systemd 的 `MemoryMax`、`MemoryHigh`、`MemoryMin`、`MemoryLow`、`MemorySwapMax` 分别对应 v2 的 max、high、min、low 与 swap.max，裸机或 systemd 管理的服务可以直接写，Kubernetes 里的 cgroup 生命周期由 kubelet 与运行时管理，只能通过 kubelet 配置、运行时配置或者特权 sidecar 间接写入。

在 Kubernetes 里落地四档语义有三条路：在 kubelet 侧开启对应能力，用特权 sidecar 或 DaemonSet 直接写 cgroup 文件，或者接受只有 max 一档的现状并把监控与告警做厚，三条路都有代价，选择取决于团队愿意把复杂度放在哪一层，而不是哪条路更「高级」。

如果你在运维一个多租户节点，监控四件套之外还要看节点的整体视角，容器里的 `/sys/fs/cgroup` 只展示容器这一层，Pod 层与节点层被 cgroup 命名空间挡住了，要在节点上或者通过 cAdvisor 一类组件把 Pod slice 与节点 cgroup 的 events 一起采上来。

Kubernetes 的 cgroup 路径本身也值得记住，systemd cgroup 驱动下是 `kubepods.slice/kubepods-burstable.slice/kubepods-burstable-pod<UID>.slice/cri-containerd-<ID>.scope` 这样的嵌套，Pod 与容器各占一层，排查时从 `/proc/<pid>/cgroup` 反查最可靠，不要凭 YAML 猜路径。

systemd 侧的配置同样有层级概念，`MemoryMax` 写在 service 上只约束该服务，写在 slice 上约束整棵子树，父子同时设置时子层的值不能突破父层，这与 v2 的有效边界被祖先封顶是同一条规则。

内存限制的治理最终要回到容量模型，requests 决定调度时预留多少，limits 决定运行时最多拿多少，两者的差额就是超卖空间，而 `memory.high`、`memory.min` 与 `memory.low` 是在这个模型之上做的精细调节，脱离容量模型单独调这些旋钮，只会把问题从一处挪到另一处。

容器侧的治理边界与 kubelet 侧的软多租户边界可以对照 [[云原生/Kubernetes核心原理与架构/20 kubelet 节点深潜与软多租户边界——SyncLoop、PLEG、拓扑管理器与集群隔离治理|kubelet 节点深潜与软多租户边界]] 一起看，本文只关心一件事：无论走哪条路，写下去的那个文件到底约束了什么。

回到大页与容器的交界，[[Linux/内存管理/07 大页内存 HugePage：TLB Miss的终极解法|大页内存 HugePage]] 那一篇讲过 hugetlb 池默认不记入 `memory.current`，只有挂载时打开 `memory_hugetlb_accounting` 才会计账，用大页的容器与只用普通页的容器，内存限制与 OOM 的表现可能完全不同。

另一个交界是 [[Linux/文件系统与存储/03 Page Cache 与脏页回写——Linux 为什么用内存缓存磁盘|Page Cache 与脏页回写]]，容器读写的文件页都记在容器账上，`file_dirty` 与 `file_writeback` 把回写状态带进了容器，同一个文件被多个容器读写时，页的归属与回写延迟都会影响哪个容器先撞墙。

```bash
# 一套最小可用的容器内存巡检
$ cd /sys/fs/cgroup/kubepods.slice/.../container.scope
$ cat memory.current memory.peak memory.max memory.high
$ grep -E '^(anon|file|shmem|kernel|sock|inactive_file|file_dirty|file_writeback) ' memory.stat
$ cat memory.events memory.pressure
```

这段巡检里，`memory.current` 与 `memory.max` 回答现在有没有超，`memory.peak` 回答有没有撞过，`memory.stat` 回答撞的时候账上是什么，`memory.events` 与 `memory.pressure` 回答撞的是哪一档以及等了多久。

需要明确的是，这些观测项不是孤立指标，任何一个单独看都会误导，`current` 贴顶而 working set 很低时容器可能很健康，`current` 只有七成而 working set 贴顶时容器可能已经危险，`high` 增长而 `oom_kill` 为零时问题在延迟而不在死亡。

从设计思想上看，cgroup v2 的内存控制器把「保护」「限制」「节流」「账本」「事件」拆成彼此正交的接口，而 v1 用几本账与多棵树逼近同一个目标，中间留下了 soft_limit 无效、use_hierarchy 历史陷阱、memsw 公式迁移之类的坑，理解这条演进线，比背下每个文件的名字更重要。

**配置的每一档都在替别人做决定，你给这个容器多留的缓冲，是另一个容器少拿到的余量。** 所谓合理的内存限制，不过是把这些决定显式化、可度量、可回退，而观测与事件计数就是让这些决定可被验证的凭据。

内存子系统的最后一篇，我们会把视角从单个容器抬回整台机器，看看 free、NUMA、大页与 perf 这些工具如何拼成一套完整的内存观测与调优链路。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux cgroup 内存子系统的层级结构、四档限制语义、回收与回写路径，以及容器「没超 limit 却被 OOMKilled」的完整归因方法。

回顾整条主线，我们先从一次 OOMKilled 现场出发，把档位、账本与时刻三个维度分开，再沿着 cgroup v1 的多棵树走到 v2 的统一树，理解了 subtree_control、内部进程约束与 cgroup 命名空间带来的视图截断；接着我们把 memory.current 与 memory.stat 拆开，看到了 anon、file、shmem、kernel、sock 各自的位置，也看清了 file 包含 shmem、shmem 挂在匿名 LRU 上这些容易误判的口径；随后我们逐档拆开 min、low、high、max 与 swap 侧的两档，走完 charge、直接回收、脏页回写、节流与 memcg OOM 的链路，并用 PSI 与 memory.events 把等待时间与触发次数分开；最后我们把七类 OOMKilled 成因整理成一张可逐条排除的判据表，并落到 Kubernetes 与 systemd 的配置边界上。整篇文章想传递的方法只有一句，遇到容器内存问题先确定你看的是哪一档、哪一层、哪一个时刻，再去讨论加不加内存。

**容器内存隔离的本质不是划出一块独立内存，而是把页的分配与回收挂在一棵层级账本的节点上。** 理解了这一点，你就不会再问「为什么没到 limit 就被杀了」，而会先问撞的是哪一档、记的是哪一层、看的是哪一个时刻；在下一篇文章中，我会把单个容器的视角抬回整台机器，为你讲解 [[Linux/内存管理/09 内存观测与调优：从 free 到 NUMA、大页与 perf 的工具链|内存观测与调优]] 的工具链。

## 参考资料

1. Linux Kernel Documentation, *Control Group v2*（Memory 控制器）：https://docs.kernel.org/admin-guide/cgroup-v2.html
2. Linux Kernel Documentation, *Memory Resource Controller*（cgroup v1）：https://docs.kernel.org/admin-guide/cgroup-v1/memory.html
3. Linux Kernel Documentation, *PSI - Pressure Stall Information*：https://docs.kernel.org/accounting/psi.html
4. Linux Kernel Documentation, *HugeTLB Pages*：https://docs.kernel.org/admin-guide/mm/hugetlbpage.html
5. Kubernetes Documentation, *About cgroup v2*：https://kubernetes.io/docs/concepts/architecture/cgroups/
6. Kubernetes Enhancement Proposal, *KEP-2570: Memory QoS*：https://github.com/kubernetes/enhancements/tree/master/keps/sig-node/2570-memory-qos
7. Kubernetes Enhancement Proposal, *KEP-2837: Pod Level Resource Specifications*：https://github.com/kubernetes/enhancements/tree/master/keps/sig-node/2837-pod-level-resource-spec
8. Linux Kernel Source, `mm/memcontrol.c`、`mm/vmscan.c`、`mm/page-writeback.c`：https://github.com/torvalds/linux
