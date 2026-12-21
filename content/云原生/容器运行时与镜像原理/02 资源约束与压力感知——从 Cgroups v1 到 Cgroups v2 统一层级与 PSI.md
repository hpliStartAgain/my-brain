---
title: "02 资源约束与压力感知——从 Cgroups v1 到 Cgroups v2 统一层级与 PSI"
date: 2026-12-16
tags: [云原生, 容器, Linux, cgroups, 可观测性]
keywords: [Cgroups v1, Cgroups v2, PSI, cpu.max, memory.high, memory.max, memory.swap.max, io.max, Page Cache]
aliases: [资源约束与压力感知, Cgroups v1与v2对比, PSI压力失速信息]
---

# 02 资源约束与压力感知——从 Cgroups v1 到 Cgroups v2 统一层级与 PSI

**摘要：**

仅有 Linux Namespace 的视图隔离还远远构不成一个安全的容器运行环境：互相看不见的进程依然共享着同一套宿主机物理资源，随时可能因为 CPU 抢占、内存泄漏或磁盘刷盘拥堵拖垮整台节点。本文沿「资源失控事故 → Cgroups v1 结构性困局 → Cgroups v2 统一层级革命 → 三大控制器机制 → Kubernetes 资源映射与 OOM 排查 → PSI 压力观测体系」这条因果链，为你彻底讲透容器资源约束的内核实现。文章先推演无限制状态下全局 OOM 误杀、CPU 时间片饥饿与 Page Cache 异步回写归属错位的真实故障；接着对比 Cgroups v1 多树分离模型与 Cgroups v2 单一统一层级树的架构差异，通过宿主机 `/sys/fs/cgroup/` 实操验证 `cgroup.controllers`、`cgroup.subtree_control` 与无内部进程约束；随后深入剖析 `cpu.max` 周期限流、`memory.high` 与 `memory.max` 及 `memory.swap.max` 三级防线、`io.max` 协同 `cgroup writeback` 的回写归账机制，并完整走通 Kubernetes `requests`/`limits` 到 Cgroups v2 的翻译与五步 OOM 诊断链；最后讲解 PSI 中 `some` 与 `full` 指标如何把「资源不够用」量化为可提前预警的工程信号。

## 为什么仅有 Namespace 还不够：从「看得见」到「用得了」

今天我和你分享的主题是：容器的资源约束与压力感知，以及 Linux 内核如何从 Cgroups v1 演进到 Cgroups v2 统一层级与 PSI 机制。

[[云原生/容器运行时与镜像原理/01 容器的本质——从进程边界、Linux Namespace 到 OCI 运行时标准|在上一篇文章中]]，我为你详细讲解了容器的本质，以及 Linux Namespace 如何通过修改进程指针的方式，替容器施展一套「看不到宿主机和其他容器」的视图障眼法。

不过，把一台物理机上的二十个应用用 Namespace 隔离开来之后，一个更加隐蔽、破坏力却更大的问题马上就会暴露出来：进程之间虽然互相「看不见」对方了，但它们依然在同时抢占同一台宿主机上的物理 CPU、物理内存和磁盘 I/O 带宽。

为了让你直观感受到这种「只隔离视图、不限制资源」的灾难，我们不妨把三个在没有资源边界的多租户节点上反复上演的真实事故推演一遍。

第一个事故是内存泄漏引发的全局 OOM 误杀。假设一台 16 核 64 GB 内存的宿主机上同时跑着 20 个容器，其中容器 A 里的业务进程发生了堆外内存泄漏，每分钟悄悄吃掉 200 MB 内存。几个小时后，整台宿主机的空闲内存被彻底榨干，Linux 内核不得不唤醒全局 OOM Killer（Out-of-Memory Killer），按照各进程的 `oom_score` 评分从高到低挑选牺牲者来释放内存。

真正荒唐的一幕就在这时候发生了：由于容器 A 把泄漏分散在几十个子进程或大块未触发最高评分权重的区域里，而旁边老老实实干活的容器 B 恰好是一个持有了大量匿名映射与缓存页面的单体数据库进程，容器 B 的全局 `oom_score` 反倒排在了第一名。结果，无辜的容器 B 被宿主机 OOM Killer 当场砍死，业务监控面板上刺眼地挂出「容器 B OOM 重启」，可真正制造内存泄漏的容器 A 却安然无恙地继续膨胀。

第二个事故是 CPU 的无声抢占。凌晨两点，部署在同一台节点上的容器 A 启动了一个离线报表计算任务，短短几秒钟就把宿主机全部 16 个逻辑核心跑满至 100%。同一机器上的在线微服务容器 B 并没有像 OOM 那样立刻崩溃，它遭遇的是更加隐蔽的灾难：原本每次只需 20 毫秒响应的 HTTP 请求，因为拿不到足够的 CPU 调度时间片，P99 延迟瞬间飙升到 800 毫秒以上，Kubernetes 健康检查探针接连超时，负载均衡器随即把健康的实例全部摘除。

第三个事故是磁盘 I/O 的排队连坐。容器 A 把应用日志级别误开到了 DEBUG 并疯狂往本地盘狂写日志，瞬间把底层磁盘的 IOPS 和吞吐队列打满。同一时刻，共用同一块物理盘的容器 C 正好在执行交易落库 `fsync()`，每次落盘都得排在容器 A 庞大的异步刷盘队列后面苦苦等待，整个业务链路出现大面积超时雪崩。

把这三个事故叠在一起，你就能立刻看清单靠 Namespace 的巨大漏洞。

**如果说 Namespace 解决的是进程「能看到什么」的视图隔离问题，那么 Cgroups 解决的则是进程「能用多少」的资源边界与故障域收敛问题。**

只有当每个容器都被画上了清晰的资源红线之后，容器 A 的内存泄漏才会被牢牢关在自己的配额笼子里，最终只触发属于它自己的组内 OOM，绝不连坐无辜的容器 B；容器 A 的批处理任务依然可以满负荷运算，但最多也只能消耗分配给它的几个核，在线微服务的延迟曲线得以纹丝不动。

从历史渊源上看，Cgroups（全称 Control Groups，控制组）正是 Google 工程师 Paul Menage 与 Rohit Seth 在 2006 年围绕数据中心大规模混部需求发起的项目，最初的名字极其直白地叫作「process containers」，并于 2008 年初随 Linux 2.6.24 正式合入主线内核。此后 Google 内部演进出的 Borg 系统以及今天云原生世界里的 Kubernetes `requests`/`limits` 资源模型，正是直接踩在 Cgroups 这块地基之上生长出来的（关于内核内存子系统如何与 Cgroups 协同记账，你可以结合 [[Linux/内存管理/00 专栏导览|Linux 内存管理]] 一起对照理解）。

在操作系统层面，Cgroups 主要通过「层级（Hierarchy）」与「控制器（Controller）」两个基本概念来履行四项正交职能：限制（Limiting，设定物理用量硬天花板）、优先级分配（Prioritization，发生资源竞争时按权重切分时间片或带宽）、记账（Accounting，为 `kubectl top` 和 Prometheus 监控提供权威用量账本），以及进程控制（Control，通过 `cgroup.freeze` 将整组进程瞬间冻结或恢复）。

值得一提的是，Cgroups 并没有发明任何复杂的新系统调用，它完美践行了 Linux「一切皆文件」的哲学：内核在 `/sys/fs/cgroup/` 下挂载出一套虚拟文件系统，每个目录就是一个控制组，你用 `mkdir` 建目录、往 `cgroup.procs` 里 `echo` 一个进程 PID、往 `memory.max` 里 `echo` 一个数字，就已经完成了对一组进程的内核级资源限制。

## Cgroups v1 的结构性困局：多层级树与 Page Cache 回写错位

虽然 Cgroups 在 2008 年就已经进入 Linux 主线，但早期的 Cgroups v1 架构其实带着明显的历史妥协痕迹，这种缺陷在单机跑上百个容器的现代云原生集群里终于演变成了难以修补的结构性痛点。

理解 v1 痛点的钥匙，在于看清它当年的核心组织方式：**Cgroups v1 为每一种资源控制器各自挂载了一棵彼此独立的层级树，从而把同一个进程的各类资源控制硬生生拆散到了多套互不关联的目录树里。**

你如果登录过一台还运行着早期 CentOS 7 或老旧内核的节点，去查看它的 `/sys/fs/cgroup/` 目录，看到的就会是下面这样一幅枝杈纵横的景象：

```bash
$ ls /sys/fs/cgroup/
blkio  cpu  cpu,cpuacct  cpuacct  cpuset  devices  freezer  memory  net_cls  pids

$ ls /sys/fs/cgroup/memory/kubepods/burstable/pod1234/
cgroup.procs  memory.limit_in_bytes  memory.stat  memory.usage_in_bytes  tasks
```

从这段目录列表里可以看到，`cpu` 有一棵自己的树，`memory` 有一棵自己的树，`blkio` 和 `pids` 又各自独立挂了一棵树。当年内核社区之所以这样设计，是因为不同子系统的开发进度各不相同，允许每类控制器独立挂载树结构，就能让各个模块的维护者互不阻塞地分批合入代码。

在当时那个一台服务器只跑几个静态大服务的年代，这套「按控制器分树」的设计甚至被当成一种灵活性优势：运维人员可以按部门维度划分 `cpu` 树，再按业务等级划分 `memory` 树。可一旦进入容器时代，每个容器在概念上是一个完整的资源隔离实体，v1 的多树架构立刻引爆了三大结构性病灶。

第一大病灶是同一个进程在各棵树上的身份归属彻底分裂。

由于 `cpu` 树和 `memory` 树互不相通，一个容器进程完全可能在 `cpu` 树里被挂在 `/group-A`，在 `memory` 树里却不小心被放进了 `/group-B`。内核层面根本无法回答「这个容器整体属于哪个控制组」这个最基本的问题，所有高层容器运行时（如 `dockerd`、`containerd`、`kubelet`）和监控采集器（如 `cAdvisor`）都不得不在代码里硬编码拼装五六条不同路径的目录字符串，逐个去扫 `cpu`、`memory`、`blkio` 和 `pids` 的账本再手动对齐。

第二大病灶更为致命，它是 Cgroups v1 在高并发存储混部场景下几乎无解的硬伤：不同控制器之间无法跨树联动，导致 Page Cache 异步回写的 I/O 归属发生严重错位。

我们顺着 Linux 内核写文件的真实路径走一遍，你就能立刻明白这个问题为什么会在 v1 里把生产数据库拖死。

当容器 A 在自己的应用里调用 `write()` 往日志文件里狂写数据时，Linux 为了追求极致的响应速度，绝大多数情况下并不会让进程傻等数据落进物理磁盘，而是先把数据写进内存里的 Page Cache（页缓存），标记为脏页（Dirty Page）后就直接给容器 A 返回写入成功。这一步耗费的内存，在 Cgroups v1 下会老老实实地记在容器 A 所属的 `memory` 控制组账本上。

然而，真正的磁盘写入发生在这之后：过了一两秒，内核后台的回写工作线程（比如 `bdi-flush` 或 `kworker` 内核线程）醒了过来，准备把这批积攒的脏页批量刷写到物理块设备上。到了真正要走 `blkio` 控制器实施磁盘带宽限流的这一刻，内核却犯了难——这些脏页虽然来自容器 A 的内存控制组，可实际执行物理刷盘动作的是属于根控制组的内核回写线程，而由于在 Cgroups v1 的世界里 `memory` 层级树和 `blkio` 层级树完全是两棵互相不知情的平行树，`blkio` 根本无法通过统一的组节点反查出「这一页脏数据当初到底是谁写进 Page Cache 的」。

结果就是，这股庞大的异步刷盘流量全部被 `blkio` 记账到了宿主机根控制组（Root Cgroup）头上。就算你在 Cgroups v1 里给容器 A 的 `blkio.throttle.write_bps_device` 设了极其严格的 `10 MB/s` 写入上限，只要它不加 `O_DIRECT` 绕开 Page Cache，它依然能靠后台回写线程以几百 MB/s 的速度把整块物理 NVMe 盘的写队列彻底打爆，连带把同一块盘上的数据库容器 B 卡死。

第三大病灶则是委托（Delegation）与线程粒度管理的混乱。如果你想把某个子控制组的管理权安全下放给容器内部的非特权进程（比如让容器里的自定义调度框架或 Rootless 容器自己管理子组），在 v1 里你必须小心翼翼地分别处理七八棵树的文件属主和权限；而且 v1 允许同时存在 `tasks`（按线程 TID 加入）和 `cgroup.procs`（按进程 PID 加入）两套接口，同一进程的不同线程甚至可以被硬生生拆进不同的控制组里，在共享同一套内存地址空间的多线程模型下制造出大量无法解释的记账悖论。

为了让你把 v1 这种「多树分裂 + 异步回写失控」的根源印在脑海里，我把它的内部路径画成了下面这张架构图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    APP["容器 A 进程<br/>（write() 写入缓冲文件）"] -->|"1. 记账至 memory 树"| MEM_A["memory 树：/memory/container-A<br/>（产生大量 Dirty Pages）"]
    APP -->|"2. 挂入 cpu 树"| CPU_A["cpu 树：/cpu/container-A"]
    APP -->|"3. 挂入 blkio 树"| BLK_A["blkio 树：/blkio/container-A<br/>（设限 10 MB/s）"]

    MEM_A -.->|"v1 两棵树彼此隔离<br/>无法传递归属标识"| FLUSH["内核回写线程 kworker/flush"]
    FLUSH -->|"4. 异步刷盘错归根组，绕过限流"| ROOT_BLK["blkio 树：/blkio/ 根控制组<br/>（无限制打满物理磁盘队列）"]

    classDef app fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef tree fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef err fill:#44475a,stroke:#ff79c6,color:#f8f8f2

    class APP app
    class MEM_A,CPU_A,BLK_A tree
    class FLUSH,ROOT_BLK err
```

图 1 Cgroups v1 多层级树分离导致 Page Cache 异步回写绕过 blkio 限流的原理路径

如上图所示，Cgroups v1 的问题并不是某个具体参数的 Bug，而是「一个进程分散在多棵独立树上」这套顶层数据模型本身已经走到了尽头。要让 `memory`、`cpu` 和 `io` 真正实现跨子系统联动与清晰记账，内核必须推倒重来。

## Cgroups v2 的统一层级革命：树结构、控制器传递与核心接口

2016 年，Linux 4.5 内核正式合入了历经多年打磨的 Cgroups v2。随后经过几年生态打磨——2019 年 Fedora 31 率先默认开启 v2，2020 年底 Docker 20.10 完成全面适配，2022 年 Kubernetes v1.25 将 Cgroups v2 支持推进至正式可用（GA）——如今无论是 Ubuntu 22.04+、Debian 12 还是 RHEL 9 等主流生产发行版，都已经彻底切换到纯 Cgroups v2 模式。

在排查容器资源问题之前，你在宿主机上永远应该先敲一条最朴素的验证命令，确认脚下的节点到底跑在哪个版本的 Cgroups 文件系统上：

```bash
$ stat -fc %T /sys/fs/cgroup/
cgroup2fs
```

如果返回的是 `cgroup2fs`，说明这台宿主机启用的是纯正的 Cgroups v2 统一层级；如果返回的是 `tmpfs`，则说明系统依然挂载着旧版 Cgroups v1（或是早期兼容过渡期的 hybrid 混合模式，即同时存在 v1 分离目录和 `/sys/fs/cgroup/unified` 下的 v2 目录）。需要注意的是，排障时绝不能混用两套手册，因为例如 `memory.high` 这类弹性限流参数在 v1 下压根不存在。

Cgroups v2 做出的最革命性决定，其实极其干净利落：砍掉所有按控制器分立的平行树，整个操作系统从上到下只保留唯一一棵统一层级树（Unified Hierarchy）。

在这一棵树上，每一个控制组目录同时承载着该组进程在 `cpu`、`memory`、`io` 和 `pids` 等全部维度上的状态与约束。我们直接看一眼现代启用了 `systemd` 驱动的 Kubernetes 节点上 `/sys/fs/cgroup/` 的真实布局：

```bash
$ ls -la /sys/fs/cgroup/
cgroup.controllers
cgroup.max.depth
cgroup.procs
cgroup.stat
cgroup.subtree_control
cpu.pressure
cpu.stat
io.pressure
memory.pressure
kubepods.slice/
system.slice/
user.slice/
```

紧接着，我们顺着 `kubepods.slice` 往下展开两层，看看一个正在运行的 Pod 和它内部的容器在这棵统一树里长什么样子：

```bash
$ ls -la /sys/fs/cgroup/kubepods.slice/kubepods-burstable.slice/kubepods-burstable-pod8f4c2a1b.slice/cri-containerd-41d9e8a2.scope/
cgroup.controllers
cgroup.events
cgroup.freeze
cgroup.procs
cpu.max
cpu.pressure
cpu.stat
cpu.weight
io.max
io.pressure
io.stat
memory.current
memory.events
memory.high
memory.low
memory.max
memory.pressure
memory.stat
memory.swap.max
pids.current
pids.max
```

把这组文件列表盯紧三秒钟，你就能立刻体会到 Cgroups v2 带来的秩序感：一个容器在整棵内核控制树里只占据这唯一一个 `.scope` 目录，它所有的资源配置（`cpu.max`、`memory.max`、`io.max`、`pids.max`）、所有的实时账本（`cpu.stat`、`memory.current`、`memory.stat`），乃至组级压力指标（`cpu.pressure`、`memory.pressure`、`io.pressure`），全都整整齐齐地躺在这个同一个目录下面。

接下来，为了让你亲手摸透 Cgroups v2 层级树的运转规则，我们不借助 Docker，直接在宿主机 `/sys/fs/cgroup/` 下手工建一组父子控制组，观察它是如何逐层激活控制器的。

```bash
# 1. 进入统一根树，查看当前系统支持哪些控制器
$ cd /sys/fs/cgroup/
$ cat cgroup.controllers
cpuset cpu io memory hugetlb pids rdma misc

# 2. 创建父级实验目录 lab-parent，并查看它默认继承了哪些控制器
$ mkdir lab-parent
$ cat lab-parent/cgroup.controllers
cpuset cpu io memory hugetlb pids rdma misc

# 3. 检查 lab-parent 下级子树默认开启了哪些控制器（初始为空）
$ cat lab-parent/cgroup.subtree_control

# 4. 在 lab-parent 开启 cpu、memory、io 与 pids 控制器，供它的子控制组使用
$ echo "+cpu +memory +io +pids" > lab-parent/cgroup.subtree_control
$ mkdir lab-parent/app-leaf
$ cat lab-parent/app-leaf/cgroup.controllers
cpu io memory pids
```

请仔细品味上面第 3 步和第 4 步之间的因果关系，这里藏着 Cgroups v2 树状治理的两条核心法则。

第一条法则是按需向下逐层授权控制器。一个控制组目录下的 `cgroup.controllers` 只读文件，代表「我的父节点允许我使用的全部控制器能力清单」；而 `cgroup.subtree_control` 可写文件，决定的则是「我允许我的直接子控制组启用哪些控制器」。只有当你在父级 `lab-parent` 的 `cgroup.subtree_control` 里写入 `+cpu +memory +io +pids` 之后，下一层的 `app-leaf` 目录里才会生长出 `cpu.max`、`memory.max`、`io.max` 和 `pids.max` 这些具体控制文件。

第二条法则则是 Cgroups v2 最著名的架构铁律，叫作 No-Internal-Process Constraint（非叶子节点禁止包含进程约束）。

具体来说，除了全系统最顶层的根控制组 `/` 之外，任何非根节点都不允许同时既往自己的 `cgroup.procs` 里挂载活着的进程，又在自己的 `cgroup.subtree_control` 里开启子控制器。不信的话，你可以试着往刚才已经开启了 `subtree_control` 的 `lab-parent/cgroup.procs` 里塞进一个进程 PID，内核会直接给你甩回一个 `EBUSY`（Device or resource busy）错误。

```bash
$ echo $$ > /sys/fs/cgroup/lab-parent/cgroup.procs
bash: echo: write error: Device or resource busy
```

很多第一次切到 Cgroups v2 的开发者看到这个 `EBUSY` 都会一头雾水，其实内核之所以立下这条看似「不近人情」的规矩，是为了彻底消灭 v1 时代资源竞争的语义歧义。

设想一下，如果一个父节点既允许往里面放进程 A，又在下面挂着两个子目录 `child-1`（含进程 B）和 `child-2`（含进程 C），那么当系统发生资源争抢时，进程 A 到底是该以「父节点自身」的身份直接和子目录 `child-1` 平起平坐竞争，还是把 `child-1` 当成下属？这种模糊地带会让内核的调度和内存回收权重算账彻底失真。于是 Cgroups v2 干脆立下规矩：**所有业务进程只能挂在没有下级子控制器的叶子节点上，非叶子节点只负责做配额聚合与向下授权**（极少数确实需要把同一进程的不同线程拆进不同 CPU 控制组的场景，则通过显式向 `cgroup.type` 写入 `threaded` 启用线程模式解决，不影响进程级的 `memory` 和 `io` 约束）。

**正是凭借「唯一统一层级树 + 控制器逐层授权 + 进程仅驻留叶子节点」这三条简洁的约束，Cgroups v2 终于在内核层面确立了「父组配额绝对覆盖全部子孙、多控制器共用同一进程归属域」的确定性模型。**

现在，我们在建好的叶子节点 `lab-parent/app-leaf` 上亲手戴上一副 `50 MB` 的内存「镣铐」，让一个不断分配内存的 Python 脚本跑进去，亲眼看一看内核是如何执行硬限制与组内 OOM 的：

```bash
$ echo "52428800" > /sys/fs/cgroup/lab-parent/app-leaf/memory.max
$ echo "0" > /sys/fs/cgroup/lab-parent/app-leaf/memory.swap.max
$ (
    echo $BASHPID > /sys/fs/cgroup/lab-parent/app-leaf/cgroup.procs
    python3 -c '
data = []
for i in range(10):
    data.append(bytearray(15 * 1024 * 1024))
    print(f"allocated {(i + 1) * 15} MB")
'
)
allocated 15 MB
allocated 30 MB
Killed
```

请看这个实验里的细节：前面两次各申请 `15 MB` 时一切正常，到了第三次继续申请 `15 MB` 叠加 Python 解释器自身占用的几 MB 内存时，整组总用量瞬间撞穿了 `50 MB`（`52428800` 字节）的天花板，内核当场向子 Shell 里的 Python 进程发出不可拦截的 `SIGKILL`，终端打出 `Killed`（退出码 `137`），而外面的主 Shell 和宿主机上的其他所有容器全部安然无恙。这就是容器运行时在底层为你干的活——没有任何神秘魔法，无非就是建目录、写数字、塞 PID。

我把 Cgroups v2 这棵从根节点贯穿到 `kubepods.slice` 乃至单个容器 `.scope` 叶子节点的统一控制树画成了下面这张结构图，你可以对照着上面的目录树逐层核对。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    ROOT["/sys/fs/cgroup/（根控制组）<br/>cgroup.subtree_control: +cpu +memory +io +pids"] --> SYS["system.slice<br/>（sshd / containerd / kubelet）"]
    ROOT --> KUBE["kubepods.slice<br/>（管理集群 Pod 总配额，无内部进程）"]
    KUBE --> BURST["kubepods-burstable.slice<br/>（Burstable QoS 聚合层）"]
    BURST --> POD["kubepods-burstable-podUID.slice<br/>cpu.max / memory.max（Pod 级总天花板）"]
    POD --> PAUSE["cri-containerd-pause.scope<br/>（叶子节点：pause 进程 PID）"]
    POD --> APP["cri-containerd-app.scope<br/>（叶子节点：cpu.max / memory.high /<br/>memory.max / io.max / *.pressure）"]

    classDef root fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef slice fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef leaf fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class ROOT root
    class SYS,KUBE,BURST,POD slice
    class PAUSE,APP leaf
```

图 2 Cgroups v2 统一层级树下从根控制组到容器叶子节点的控制器与配额传递结构

从上图中不难看出，Kubernetes 的两级资源管控在 Cgroups v2 下变得异常清晰：`kubepods-burstable-pod<uid>.slice` 作为中间聚合节点不挂任何进程，只负责把 Pod 内所有容器的配额总和封顶在父层；而 `pause` 和每个业务容器各自独占一个 `.scope` 叶子节点，同时拥有完全统一的资源限制与账本接口。

## CPU、Memory 与 I/O 控制器深潜：配额限流、三级内存防线与异步回写

搭好统一层级树的骨架之后，我们把镜头贴近到最核心的三个控制器——`cpu`、`memory` 和 `io`，再加上 `cpuset` 与 `pids` 辅助控制器，看看 Cgroups v2 到底是如何用一套极其克制的接口，解决掉生产环境里最棘手的 CPU 限流抖动、内存硬杀盲区与缓冲 I/O 失控难题的。

先看 CPU 控制器。CPU 是典型的可分时复用且「可压缩」的资源（压缩的代价只是排队变慢，不会立刻死掉），Cgroups 对它只管两件互不替代的事：权重与配额。

权重对应 `cpu.weight`（取值范围 `1` 到 `10000`，默认 `100`，替代了 v1 的 `cpu.shares`）。需要牢记的是，权重只在 CPU 发生竞争时才起作用：只要物理核还有空闲，哪怕一个容器的 `cpu.weight` 只有 `20`，它也能跑满全部空闲核心；只有当多个控制组同时抢同一批核心时，内核 CFS（Completely Fair Scheduler，完全公平调度器）或新版 EEVDF 调度器才会严格按照各自 `cpu.weight` 的比例切分 CPU 时间片。在 Kubernetes 里，Pod 的 `resources.requests.cpu` 翻译下去对应的正是这个 `cpu.weight`。

而决定绝对上限的，则是 `cpu.max` 文件（替代了 v1 分拆在 `cpu.cfs_quota_us` 和 `cpu.cfs_period_us` 两个文件里的配置）。它的格式极其直观，只有用空格隔开的两个数值：`<quota> <period>`，单位均为微秒（`us`）。举个例子，如果我们要限制容器最多使用 `1.5` 个核（对应 Kubernetes 的 `limits.cpu: 1500m`），只需要在周期为 `100 ms`（`100000 us`）的基础上赋予 `150000 us` 的时间预算，或者写成 `"max 100000"` 表示不设上限：

```bash
$ echo "150000 100000" > /sys/fs/cgroup/lab-parent/app-leaf/cpu.max
$ cat /sys/fs/cgroup/lab-parent/app-leaf/cpu.max
150000 100000

$ cat /sys/fs/cgroup/lab-parent/app-leaf/cpu.stat
usage_usec 482910342
user_usec 412030110
system_usec 70880232
nr_periods 12450
nr_throttled 982
throttled_usec 41205800
```

请注意下面紧跟的 `cpu.stat` 输出，它藏着容器化领域最著名的性能陷阱——CPU Throttling（周期限流）导致的低使用率高延迟怪象。

假设你为一个 Java 微服务容器配置了 `limits.cpu: 2`（即 `cpu.max` 为 `200000 100000`），这台容器跑在一台 64 核宿主机上。日常监控面板显示这个容器的 CPU 平均利用率只有 `30%`（也就是每秒平均只用到 0.6 个核），可线上业务却时不时突然抽风，P99 请求延迟周期性地从 15 毫秒飙升到 300 多毫秒。

这究竟是怎么回事呢？原因就在 `100 ms` 周期与多线程瞬时突发的冲突里：当这个 Java 服务触发一次短促的 Young GC，或者在某个毫秒级窗口同时来了 16 个并发请求时，它的 8 个工作线程会在同一个 `100 ms` 窗口的前 `25 ms` 内同时跑在 8 个物理核上，瞬间就把整整 `200 ms`（`8 × 25 ms`）的周期预算彻底花光。于是调度器铁面无私地立刻把这个控制组标记为 throttled 状态——在当前这个 `100 ms` 周期剩下的 `75 ms` 里，哪怕宿主机另外 60 个物理核全都在闲逛，这个容器里的所有线程也必须全部冻结停摆，干等到下一个 `100 ms` 周期重新注水才能继续运行。

因此，在排查容器抖动时，千万别只盯着「CPU 利用率」那条平均值曲线，一定要去看 `cpu.stat` 里的 `nr_throttled / nr_periods`（对应 Prometheus 里 cAdvisor 采集的限流周期占比）以及 `throttled_usec` 累计受阻时长——一旦限流比例超过 5%，就说明平均利用率已经掩盖了严重的瞬时脉冲抢占。

为了让你掌握真正在工程里定配额的方法，我们按一个完整场景推演一遍：假设一台微服务稳态压测需要 `1.8` 个核，可每次 Young GC 时 8 条并行 GC 线程瞬时算力需求高达 `4` 个核。如果你图省事把 `limits.cpu` 贴着稳态设成 `2` 核，每次 GC 都必撞 `cpu.max` 限流墙；而如果盲目放大到 `4` 核又会造成整机超卖严重。

理性的工程取舍是双向收敛：一方面把 `limits.cpu` 定在 `3` 核（`"300000 100000"`），留出合理的并发突发窗口；另一方面通过 JVM 参数 `-XX:ParallelGCThreads=2` 把 GC 的瞬时并行度压低到 `2.5` 核以内。同时需要注意，部分高并发突发服务虽然可以尝试调大 `cpu.max` 的 `period` 窗口（譬如从 `100 ms` 调到 `500 ms`）以减少跨周期限流次数，但代价是一旦真的用光预算，最坏停摆等待时间也会从不到 100 毫秒拉长到将近半秒，对延迟敏感服务得不偿失。调优上线后持续盯紧 `cpu.stat` 里的 `nr_throttled / nr_periods`，确保长期稳定在 `1%` 以下，这才算形成闭环验证。

当然，如果你的核心交易或网络转发服务对微秒级调度抖动几乎零容忍，那么光靠 `cpu.weight` 和 `cpu.max` 还不够，你可以进一步启用 `cpuset` 控制器（对应 Kubernetes CPU Manager 的 `static` 策略），通过 `cpuset.cpus` 与 `cpuset.mems` 将整数核 Guaranteed Pod 独占绑定到固定物理核心与同侧 NUMA 内存节点上，彻底消除跨核缓存失效与邻居进程抢占带来的尾延迟。

接下来再看最容易把容器直接干掉的 Memory 控制器。

在进入参数解析之前，必须先打破一个最常见的账本误解：Cgroups `memory` 控制器统计的内存用量，绝对不只是应用程序自己 `malloc()` 出来的匿名页（RSS），而是由四大块共同构成的混合总账：进程堆与栈（`anon` 匿名页）、内核替进程读写磁盘文件缓存下来的页面（`file` 即 Page Cache）、内核替容器网络套接字和目录项分配的内核内存（`sock` 与 `slab` 里的 dentry/inode 缓存，在 v2 里全部默认统一计入总账，不再像 v1 那样分立混乱的 `kmem` 开关），以及未落盘的内存文件系统（`shmem` 即 `/dev/shm` 与 Kubernetes `emptyDir.medium: Memory`）。

你可以在宿主机上直接读出某容器的 `memory.stat` 与 `memory.events` 来核对这本账：

```bash
$ cat /sys/fs/cgroup/lab-parent/app-leaf/memory.stat
anon 1610612736
file 402653184
kernel 83886080
sock 33554432
shmem 16777216
pgscan 18420
pgsteal 18105
pgmajfault 342
```

在这份输出里，这个容器大约使用了 `1.5 GB` 匿名页、`384 MB` Page Cache 和 `80 MB` 内核对象；当 `pgmajfault`（触发真实磁盘缺页读盘）和 `pgscan`（内存扫描回收）开始剧烈攀升时，说明内存已经被逼得开始反复踢出缓存再重新读盘了。同样需要注意，Java 应用的堆外内存（Metaspace、线程栈、Direct Buffer、JIT 代码缓存）全部算在 Cgroups 账本里，因此即便开启了现代 JDK 的 `-XX:+UseContainerSupport`，配置 `-XX:MaxRAMPercentage` 时也通常只取 `50%–75%`，至少给堆外与 Page Cache 留出安全余量。

为了彻底治好 Cgroups v1 时代「内存不设限就不知道快满了、一设硬上限就突然惨死」的粗暴缺陷，Cgroups v2 设计了一套极具工程智慧的四档位阶梯内存防线，其中最关键的一组对照就是 `memory.high` 与 `memory.max`（外加 `memory.swap.max`）。

```bash
# 设置 512MB 软保护、1.7GB 限流软上限、2GB 硬上限，并禁用 Swap
$ echo "536870912" > memory.low
$ echo "1825361100" > memory.high
$ echo "2147483648" > memory.max
$ echo "0" > memory.swap.max
```

请看清楚这四条写入各自触发的内核行为：`memory.low` 是一道最佳努力型保护线（当整机内存紧张触发全局回收时，只要控制组用量还在 `512 MB` 以下，内核会优先去回收别的邻居的页面）；而 **`memory.high` 与 `memory.max` 则构成了「先限流自救、再保底击杀」的双重防线**。

在旧版 Cgroups v1 里，你只有一个硬顶 `memory.limit_in_bytes`：进程一直顺风顺水跑到极限，撞墙的那一微秒直接被 OOM Killer 当场劈死，留给监控和应用的预警窗口几乎为零。而 Cgroups v2 独创的 `memory.high` 是一个不会直接杀进程的弹性软上限：当组内用量一旦突破 `memory.high`（生产环境通常设为 `memory.max` 的 85%–90%），内核就会对这个控制组施加积极的 Page Cache 回收，并直接对继续申请内存的线程施加「内存分配限流惩罚（Throttle）」，让分配速度明显变慢甚至短暂停顿，但绝不杀掉进程。这就给了业务主动降级（或者给 `systemd-oomd` 等外部守护组件平稳清理）宝贵的缓冲窗口。

只有当内存用量继续冲破 `memory.max` 这道硬天花板、且经过直接内存回收依然腾不出空间时，内核才会触发组内 OOM Killer，只在本控制组内部挑选 `oom_score` 最高的进程斩杀（如果你把 `memory.oom.group` 设为 `1`，则会把整个控制组里的全部进程一起连根端掉，防止出现主进程死了、辅助进程还半死不活残留在容器里的状态撕裂）。每一次触发这些水位线，内核都会在 `memory.events` 里老老实实记上一笔：

```bash
$ cat /sys/fs/cgroup/lab-parent/app-leaf/memory.events
low 0
high 1284
max 4
oom 1
oom_kill 1
```

至于上面的 `memory.swap.max`，则是 v2 相对于 v1 的另一项重要修正。在 Cgroups v1 里，如果既想限制物理内存又想限制 Swap，你必须配置一个把两者捆绑在一起的 `memory.memsw.limit_in_bytes`（Memory + Swap 总和），极易引发配置歧义；而在 Cgroups v2 中，`memory.max` 纯粹管控物理 RAM 与缓存，`memory.swap.max` 则完全独立地管控「最多允许把多少匿名页换出到磁盘 Swap 分区」。在延迟敏感的在线微服务容器里，运维方往往将 `memory.swap.max` 显式写入 `0` 来彻底禁用 Swap——宁可让内存越界的容器在 `memory.high` 限流后干脆利落地触发组内 OOM 重启恢复，也绝不允许它陷入缓慢痛苦的磁盘换页颠簸（Thrashing）里拖垮全链路吞吐。

为了让你把内存触顶后从软限流到组内 OOM 的完整决策链看透，我把它画成了下面这张状态流转图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    ALLOC["容器进程申请内存<br/>（anon / Page Cache / kernel / shmem）"] --> CHK_HIGH{"是否超过<br/>memory.high？"}
    CHK_HIGH -->|"否"| OK["正常分配继续运行"]
    CHK_HIGH -->|"是"| HIGH_ACT["触发 memory.high 弹性防线<br/>积极回收 Page Cache 并拖慢分配速度<br/>（memory.events high +1，进程不死）"]
    HIGH_ACT --> CHK_MAX{"继续增长并触及<br/>memory.max 硬上限？"}
    CHK_MAX -->|"否"| OK
    CHK_MAX -->|"是"| RECLAIM["执行同步直接回收<br/>（Direct Reclaim）"]
    RECLAIM --> SWAP{"是否允许 Swap<br/>（memory.swap.max > 0）？"}
    SWAP -->|"是"| DO_SWAP["换出部分匿名页至 Swap"]
    SWAP -->|"否"| OOM_CHK{"仍无可用内存？"}
    DO_SWAP --> OOM_CHK
    OOM_CHK -->|"是"| KILL["触发组内 OOM Killer<br/>（oom_kill +1；仅杀本组，不伤邻居）"]

    classDef normal fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef warn fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ff79c6,color:#f8f8f2

    class ALLOC,OK normal
    class CHK_HIGH,HIGH_ACT,CHK_MAX,RECLAIM,SWAP,DO_SWAP warn
    class OOM_CHK,KILL bad
```

图 3 Cgroups v2 下 memory.high 软限流、memory.swap.max 与 memory.max 组内 OOM 的三级响应路径

如上图所示，Cgroups v2 借助 `memory.high` 在「完全正常」与「直接死亡」之间插进了一道宝贵的缓冲气囊。不过，谈到内存 OOM 还有一处极容易和编排层混淆的双重规则必须厘清：在 Kubernetes 里，kubelet 根据 `requests` 和 `limits` 给每个容器赋予不同的 `oom_score_adj`——`Guaranteed` 固定为 `-997`、`Burstable` 按申请比例落在 `2` 到 `999`、`BestEffort` 固定为 `1000`。这套 QoS 评分决定的是当宿主机全局内存耗尽时内核先牺牲哪个 Pod；而一旦某个容器自己撞破了分配给自己的 `limits.memory`（即它控制组里的 `memory.max`），触发的是组内 OOM，无论它的 QoS 是 `Guaranteed` 还是 `BestEffort`，都会在本组内必死无疑。此外，kubelet 本身还守着一道用户态驱逐防线（例如硬阈值 `memory.available<100Mi`），会在内核全局 OOM 动手之前按优先级优雅驱逐超售节点上的 Pod。

再来看 I/O 控制器与 `pids` 保险丝。在 Cgroups v2 里，旧版的 `blkio` 控制器被更名为 `io` 控制器，核心接口也从零散的 `blkio.throttle.*` 收敛到了干净的 `io.max`、`io.weight` 与延迟驱动的 `io.cost`。比如我们要把容器在设备号为 `8:0`（对应 `/dev/sda`）的块设备上的读写带宽分别限制在 `100 MB/s` 和 `50 MB/s`，写入 IOPS 限制在 `2000`，只需一条命令：

```bash
$ echo "8:0 rbps=104857600 wbps=52428800 wiops=2000" > /sys/fs/cgroup/lab-parent/app-leaf/io.max
$ echo "1024" > /sys/fs/cgroup/lab-parent/app-leaf/pids.max
```

第二行顺手写入的 `pids.max` 则是共享内核环境下成本为零却最不可或缺的保险丝——哪怕容器里跑出了一个无限 `fork()` 炸弹（如 `while true; do sleep 1 & done`），到达 `1024` 个进程或线程上限后就会立刻被 `EAGAIN` 拦截，绝不会把宿主机有限的 PID 编号池和内核进程表耗尽。

更重要的是，还记得上一节我们在 v1 里痛陈的那个 Page Cache 异步回写归属错位的绝症吗？在 Cgroups v2 唯一一棵统一层级树的底座上，Linux 内核终于补上了 cgroup-aware writeback（控制组感知的异步回写）机制。由于现在 `memory` 和 `io` 控制器共享同一张控制组节点拓扑，当容器 A 在内存里弄脏了一个 Page Cache 页时，内核就会把容器 A 所属的唯一 cgroup ID 绑定记录在这个页与 inode 写回结构上；哪怕一秒钟后真正刷盘的是内核后台线程，I/O 调度层也能准确查出「这批脏页的债主是容器 A」，把这次写盘吞吐精准扣除在容器 A 的 `io.max` 账本里，彻底堵死了「缓冲写入绕过 I/O 限流」的漏洞。

顺带一提的是，除了静态卡死读写速率的 `io.max`，Linux 5.0 之后还在 Cgroups v2 中引入了由 Facebook 主导的 `io.cost` 控制模型。在实际存储设备上，顺序写与随机小写的硬件成本天差地别，硬设一个固定 `wbps` 往往要么把 SSD 带宽憋死、要么在随机读并发时依然把延迟拖垮；而 `io.cost` 会实时测量底层块设备的吞吐与队列延迟特性，只要检测到设备延迟逼近预设阈值，就按各控制组的权重动态削减低优先级任务的 I/O 下发配额，既保住了高优先级数据库的尾部延迟，又让空闲时的 NVMe 盘跑满吞吐。当然，对于延迟极端敏感的数据库负载而言，把数据卷挂载在独立的物理块设备上依然比在同一块共享盘上单纯依赖 Cgroups 限流更加可靠。

为了方便你在维护存量节点与升级新版环境时对照查表，我把 Cgroups v1 与 Cgroups v2 在核心控制器与架构行为上的关键差异整理在了下面这张对照表里。

| 控制维度 | Cgroups v1 接口与行为 | Cgroups v2 接口与行为 | 核心工程差异与收益 |
| :--- | :--- | :--- | :--- |
| 层级组织方式 | 按控制器分立挂载多棵树 | 唯一一棵统一层级树 | 进程归属唯一，支持多控制器跨子系统协同 |
| 进程驻留规则 | 任意非叶子组均可挂载 `tasks` | 非叶子节点禁止包含进程 | 消除父组进程与子组竞争配额的语义歧义 |
| CPU 权重与上限 | `cpu.shares` 与 `cpu.cfs_quota_us` | `cpu.weight`（1–10000）与 `cpu.max` | 权重范围标准化，配额与周期合一配置 |
| 内存硬顶与缓冲 | 仅硬顶 `memory.limit_in_bytes` | 新增 `memory.high` 软限流 + `memory.max` | 触发硬 OOM 前先做温和限流与缓存回收 |
| Swap 控制模型 | `memory.memsw.limit_in_bytes` 捆绑 | `memory.swap.max` 与物理内存解耦 | 避免总账混淆，可独立精准禁用或限额 Swap |
| 缓冲 I/O 回写 | 异步刷盘归属根组，绕过 `blkio` 限流 | `io.max` 联合 `cgroup writeback` 归账 | 彻底堵住异步日志写入打爆共享盘的漏洞 |
| 组级压力观测 | 无原生组级压力接口 | 原生提供 `cpu/memory/io.pressure`（PSI） | 将资源争抢量化为停摆耗时比例，可提前预警 |

## 从编排层到内核账本：Kubernetes 资源映射与 OOM 排查实操

理解了 Cgroups v2 的底层参数之后，我们把视角往上抬半格，看一看 Docker 与 Kubernetes 这类容器运行时和编排系统究竟是如何把用户写在声明文件里的 `requests`、`limits`，一一翻译成宿主机 `/sys/fs/cgroup/` 里的数字的。

很多线上资源事故的根因，其实并不在内核本身有多晦涩，而在于工程师只盯着 Kubernetes YAML 里的抽象字段，却不知道下面落地到 Cgroups 文件时究竟长什么样。下面是一份典型的在线业务 Pod 资源声明：

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: payment-api
spec:
  containers:
  - name: server
    image: myrepo/payment-api:v2.4
    resources:
      requests:
        cpu: "500m"
        memory: "2Gi"
      limits:
        cpu: "2"
        memory: "4Gi"
```

当 kubelet 在工作节点上接到这个 Pod 调度指令后，它会通过 CRI 接口把 `resources` 字段交给 `containerd` 与 `runc`，最终落进这只容器的 `.scope` 目录里，翻译出四组截然不同的内核行为：

1. `requests.cpu: "500m"` 翻译成 `cpu.weight`。在 Cgroups v1 里，kubelet 的换算公式是 `milliCPU × 1024 / 1000`（`500m` 即 `512` shares）；而在 Cgroups v2 下，`cpu.weight` 的取值范围是 `1` 到 `10000`（默认 `100` 对应 `1024` shares），kubelet 按对应比例公式将其折算写入 `cpu.weight`（约为 `20` 左右）。记住，这个数字只在宿主机 CPU 发生竞争时才分配相对权重，并不限制容器在空闲时跑满更多核心。
2. `limits.cpu: "2"` 翻译成 `cpu.max`。kubelet 将 `2` 核乘以默认 `100 ms` 调度周期，往容器目录的 `cpu.max` 写入 `"200000 100000"`。只要一个周期内消耗超过 `200 ms` 的核时，无论宿主机其他核是否闲着，这个容器都会被立刻限流。
3. `limits.memory: "4Gi"` 翻译成 `memory.max`。kubelet 直接把 `4 × 1024^3 = 4294967296` 字节写入 `memory.max`，并在默认禁用 Swap 的集群策略下将 `memory.swap.max` 设为 `0`。这是一道真正的硬死线，超过即触发组内 OOM。
4. `requests.memory: "2Gi"` 不会直接写入 `memory.max`。默认情况下，它主要是调度器挑选节点时的「信用额度」以及 kubelet 核算节点可用内存驱逐阈值与 Pod QoS 等级的依据；只有当节点显式开启了内存 QoS 特性门控（如 `MemoryQoS`）时，kubelet 才会把它映射成 `memory.min` 或 `memory.low` 来保护这部分基础工作集不被轻易回收，并按比例估算设置 `memory.high`。

**这就是理解 Kubernetes 资源模型的底层密码：`requests.cpu` 决定竞争时的相对权重、`limits.cpu` 与 `limits.memory` 落成内核硬配额，而 `requests.memory` 本质上是建立在信用超售与 QoS 清偿顺序之上的调度承诺。**

除了限制与权重，别忘了前面提到的第四项职能「进程控制」：当你在本地调试执行 `docker pause <container>` 时，运行时并没有向容器发送 `SIGSTOP` 信号（因为 `SIGSTOP` 会改写进程在父进程眼里的信号状态甚至唤醒阻塞等待），而是直接往容器 Cgroups v2 目录的 `cgroup.freeze` 文件写入 `1`。

```bash
# 冻结整组进程（哪怕期间容器内部不断产生新子进程也会一并挂起）
$ echo "1" > /sys/fs/cgroup/lab-parent/app-leaf/cgroup.freeze
$ cat /sys/fs/cgroup/lab-parent/app-leaf/cgroup.events
populated 1
frozen 1

# 恢复整组进程执行
$ echo "0" > /sys/fs/cgroup/lab-parent/app-leaf/cgroup.freeze
```

通过 `cgroup.freeze` 把整棵控制组置入 `frozen 1` 状态，内核会在进程调度器层面安全地把该组全部任务挂起，并在状态完好无损的情况下随时恢复，这也是容器快照冻结与 CRIU 热迁移时保证文件系统和内存一致性的前提条件。

接下来，我们再把生产环境里最高频的「容器莫名其妙重启、退出码 `137`」故障，串成一套可以直接照单执行的五步 OOM 诊断流程。一旦线上业务容器发生异常退出，你在节点上按下面这个顺序查，通常三分钟内就能定案：

第一步，在 Pod 状态或 `crictl inspect` 里确认退出码为 `137`（即 `128 + 9`，代表收到了内核强杀信号 `SIGKILL`），并检查 `State.OOMKilled` 标记是否为 `true`。

第二步，立刻登录宿主机执行 `dmesg -T | grep -i -E "killed process|Memory cgroup"`，从内核环形缓冲区拿到真正的案发现场证词：

```bash
$ dmesg -T | grep -i -E "killed process|Memory cgroup"
[Tue Dec 16 14:22:08 2026] Memory cgroup out of memory: Killed process 31042 (java) total-vm:5124800kB, anon-rss:4180200kB, file-rss:12400kB, shmem-rss:0kB, UID:1000
```

请看清日志开头的关键词：`Memory cgroup out of memory`。这四个词一锤定音地告诉你，这不是宿主机全局物理内存耗尽，而是这个容器自己的 Cgroup 控制组撞穿了 `memory.max`（此时 `anon-rss` 已经高达 `4.18 GB`），由组内 OOM Killer 精准处决了名为 `java` 的 `31042` 号进程。

第三步，查看该控制组目录下的 `memory.events`，确认 `oom` 和 `oom_kill` 计数是否同步增长，排除因为人工手动执行 `kill -9` 或 `livenessProbe` 超时强杀导致的退出码 `137` 误判。

第四步，对比 `memory.stat` 中的 `anon`、`file`、`kernel` 和 `sock` 比例，确定内存究竟是被谁吃掉的。如果是 `anon` 持续呈单调斜率攀升，多半是应用代码内存泄漏或并发缓存未设上限；如果 `anon` 平稳而 `file`（Page Cache）或 `sock`（TCP 发送接收缓冲）异常庞大，则需要检查大文件读写模式或长连接突发堆积；如果是 Java 服务且 `anon-rss` 明显大于 `-Xmx` 设定值，就要核对 `Metaspace`、`DirectByteBuffer` 堆外内存与线程栈总量，按照 `memory.max >= 1.5 × Xmx` 的经验基线重新核算容量。

第五步，根据病因做针对性收敛：如果是真实容量增长，调大 `limits.memory`；如果是瞬时突发抖动，引入 `memory.high` 弹性限流缓冲并在业务层收窄并发队列；如果是内存泄漏，则直接把 `memory.stat` 与线程分配画像交回业务侧修补代码，而不是盲目加内存。

把资源配置与诊断流程打通之后，还有一个紧迫的问题摆在面前：OOM 终究是进程「已经死了」之后的事后尸检，我们能不能在进程快要卡死、快要撞墙之前就提前看见危机？这就是下一节 PSI 机制登场的真正舞台。

## PSI 压力失速信息：把「资源不够用」量化为可观测信号

把上面的控制参数全部配齐之后，一个在实际生产运维中最让 SRE 团队头疼的问题才刚刚浮出水面：**我们到底怎么才能在服务崩溃之前，提前准确地感知到「资源真的不够用了」？**

在过去很长一段时间里，监控大盘用来判断节点或容器是否健康的标准几乎只有「资源利用率百分比」——比如 CPU 使用率 85% 告警，内存使用率 90% 告警。可只要你在高并发集群里处理过几次复杂性能故障，就会深刻体会到「利用率」这个指标有多容易撒谎。

举两个最典型的反例：第一个反例是，一个单线程或少量线程跑满计算任务的批量程序把 CPU 跑到了 `95%`，但就绪队列里没有任何等待调度的任务，它自己的吞吐稳如泰山，此时 `95%` 其实是健康的高效饱和；第二个反例恰恰相反，一台混部机器的 CPU 平均利用率甚至只有 `55%`，或者某容器内存账本里还有 `30%` 可随时回收的 Page Cache，但因为某几个突发周期里几十个线程疯狂抢占时间片触发 `cpu.max` 限流、或者内存不断发生主缺页同步抖动，业务线程有一半的时间都卡在原地等待调度或等待内存回收，此时服务延迟早已彻底崩盘，可「利用率面板」却还绿油油一片。

换句话说，**传统的利用率只能告诉你资源「有多忙」，却无法回答业务线程「有多痛」。**

为了彻底填补这个可观测性盲区，Facebook 工程师在 2018 年底将 PSI（Pressure Stall Information，压力失速信息）机制正式合入 Linux 4.20 主线内核，并且依托 Cgroups v2 的统一层级树，直接把精细到每一个容器控制组粒度的压力文件暴露在了 `/sys/fs/cgroup/` 目录下。

下面是一组真实的 Cgroups v2 容器控制组下的 PSI 输出推演，我们直接在宿主机上读取一个处于高并发压测中的容器目录里的三份 `*.pressure` 文件：

```bash
$ cd /sys/fs/cgroup/kubepods.slice/kubepods-burstable.slice/kubepods-burstable-pod8f4c2a1b.slice/cri-containerd-41d9e8a2.scope/

$ cat cpu.pressure
some avg10=18.42 avg60=11.05 avg300=4.60 total=84210540
full avg10=3.15 avg60=1.82 avg300=0.45 total=14920311

$ cat memory.pressure
some avg10=6.20 avg60=4.10 avg300=1.35 total=28190440
full avg10=0.80 avg60=0.35 avg300=0.10 total=3910200

$ cat io.pressure
some avg10=24.50 avg60=19.80 avg300=9.12 total=112049820
full avg10=12.30 avg60=8.40 avg300=3.20 total=54820100
```

读懂这六行数字，你就拿到了一套直接透视内核调度等待队列的 X 光片。每一行里的 `avg10`、`avg60` 和 `avg300` 分别代表过去 10 秒、60 秒和 300 秒内，该控制组中因为等待对应资源而陷入停摆（Stall）的时间占比百分比（比如 `avg10=18.42` 表示最近 10 秒内有 18.42% 的时间发生了停摆），而末尾的 `total` 则是控制组创建以来累计停摆的总微秒数。

为什么监控系统在采集 PSI 时往往既看 `avg10`/`avg60`，又极其看重末尾那个不起眼的 `total` 字段呢？我们来算一笔简单的账：假设 Prometheus 采集端每 15 秒抓取一次指标，如果在两次抓取之间的 `15,000,000` 微秒自然时间里，`io.pressure` 的 `full` 行 `total` 从 `54,820,100` 跳升到了 `57,820,100`，这就意味着过去 15 秒里容器整整有 `3,000,000` 微秒（即 `20%` 的墙上时间）处于彻底卡死状态——`total` 累计微秒计数器不会错过任何一次 10 秒间隔之间的尖峰，结合 `rate()` 函数求导就能还原出精确无损的压力曲线。

这里面最核心、也是最需要你精准区分的，就是 `some` 与 `full` 这两行之间的本质语义差别：

- `some` 行统计的是：组内「至少有一个可运行任务」因为等待该资源而卡住的时间占比。举个例子，在 `cpu.pressure` 里 `avg10=18.42`，意味着过去 10 秒中有 18.42% 的时间，这个容器里至少有一个原本准备好跑起来的线程被迫停在运行队列里干等 CPU（或被 `cpu.max` 限流卡住），即便当时可能还有另一个线程正在核上运行。对于单核容器里同时运行一条主业务线程与一条辅助线程的场景，`some` 上升说明它们在互相抢占时间片，属于「出现资源排队竞争」的早期信号。
- `full` 行统计的则是：组内「所有非空闲任务同时全部」因为等待该资源而卡住的时间占比。这意味着在 `full` 统计的这段时间里，整个容器里没有任何一个线程能向前推进一步工作，整组算力处于彻底停滞的「全员干等」状态。

理解了 `some` 和 `full` 的区别，上面那段输出里的三个信号就能立刻串联出一幅清晰的故障现场图：

先看 `memory.pressure`：在健康状态下，它应该长期趴在接近 `0.00` 的水平线上，可一旦 `some` 跳升到 `6.20` 且 `full` 也开始出现 `0.80`，说明这个容器已经触及了 `memory.high` 或进入了频繁的直接内存回收与缺页阻塞阶段，业务线程正在一边申请内存一边卡顿等待内核腾出页面——此时虽然 `memory.events` 里的 `oom_kill` 还是 `0`，但距离真正被杀已经只剩最后一步。

再看 `io.pressure`：`some` 高达 `24.50%` 且 `full` 达到 `12.30%`，说明这 10 秒钟里足足有 12.3% 的时间全容器线程都在同步卡在磁盘 I/O 等待（或者异步回写反压阻塞）上，整个服务实际上已经陷入周期性假死。

而对于 `cpu.pressure`，这里还有一个 Cgroups v2 独有的绝妙细节：如果你在宿主机全局查看 `/proc/pressure/cpu`，你会发现系统全局层面的 CPU PSI 原本只有 `some` 行而没有 `full` 行（因为在整台正常运行的操作系统上总有系统任务在调度）；但在 Cgroups v2 的控制组目录里，`cpu.pressure` 却同时暴露出了 `full` 行。原因很简单——当这个容器触发 `cpu.max` 周期限流时，整个控制组的所有线程会被内核同时强行挂起停摆，这就制造出了「全组任务同时无 CPU 可用」的纯 `full` 失速时段。因此，容器目录里的 `cpu.pressure` `full` 行几乎就是 CFS 带宽限流影响面最诚实的放大镜。

结合前面讲过的 `cpu.stat` 和 `memory.events`，我们在生产可观测性体系里终于可以把容器资源危机拆解成一道清晰的「三阶告警阶梯」，而不是像过去那样等到 Pod 突然重启了才去翻尸检报告。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    S1["第一阶：早期痛苦感知<br/>PSI cpu/memory/io.pressure<br/>some / full 持续抬升"] -->|"资源竞争加剧，触发规则惩罚"| S2["第二阶：规则限流介入<br/>cpu.stat nr_throttled 攀升<br/>memory.events high 计数增长"]
    S2 -->|"限流缓冲耗尽，触碰硬边界"| S3["第三阶：最终裁决动作<br/>systemd-oomd 主动止损<br/>kubelet 优雅驱逐或内核 oom_kill"]

    classDef s1 fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef s2 fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef s3 fill:#44475a,stroke:#ff79c6,color:#f8f8f2

    class S1 s1
    class S2 s2
    class S3 s3
```

图 4 结合 PSI、Cgroups 限流计数与 OOM 事件构成的三阶容器资源可观测告警阶梯

从上图中不难看出，这套三阶防线已经开始在现代 Linux 与云原生基础设施里自动闭环运转：比如在现代桌面与服务器发行版上标配的 `systemd-oomd` 守护进程，不再傻等到内核物理内存彻底耗尽才触发随机卡死的内核级全局 OOM，而是实时轮询各 Cgroups 控制组的 `memory.pressure`——只要某个分支的 `avg10` 或 `avg60` 内存失速持续超过预设阈值（如超过 60% 并伴随高额交换或回收），它就会趁着系统还具备调度响应能力，果断按策略提前杀掉那个正在制造全机抖动的失控控制组；而在 Kubernetes 节点侧，社区也通过 KEP-4205 将节点和 Pod 粒度的 PSI 指标直接接入 kubelet `/metrics/cadvisor` 与 `Summary API`（在 Kubernetes v1.33+ 逐步走向 Beta 默认启用），让调度器、弹性伸缩器和节点驱逐组件都能直接看懂容器「到底有多痛」。

说到整个节点的稳定性守卫，还有一个和 Cgroups 树状切分密不可分的工程前提不能漏掉，那就是宿主机自身守护进程的独立保护边界。在同一台生产服务器上，除了 `kubepods.slice` 底下运行的成百上千个业务容器之外，`system.slice` 里还常驻着 `sshd`、`systemd-journald`、`containerd`、监控 Agent 与日志采集器。如果节点不显式预留 `system-reserved` 与 `kube-reserved`（本质上是限制 `kubepods.slice` 自身能触及的总配额天花板），一旦多个 Burstable 业务容器同时发生突发内存增长，往往还没等业务自身崩溃，没有独立配额护体的监控组件和 `kubelet` 就先被挤垮甚至失去响应，整个节点瞬间陷入既连不上 SSH、又收不到任何告警指标的「失联黑盒」状态。

最后，照例需要把 Cgroups 自身的能力边界划清楚，避免你对它产生「凡是资源隔离都找 Cgroups」的错觉。目前 Cgroups 原生并不直接管控网络出入口带宽（容器限速依赖 `tc`/qdisc 流量整形与 eBPF TC 钩子）、不直接负责本地文件系统容量配额（依赖 XFS/ext4 Project Quota 或 LVM/ephemeral-storage 监控），也不直接切分 GPU 显存与算力单元（依赖 NVIDIA MIG 硬件切分、MPS 或 Time-Slicing 配合设备插件暴露）。遇到「设了 Cgroups 限制却没拦住网络打满或写爆 `/tmp`」的情况时，排查方向要果断切出 `/sys/fs/cgroup/`，去对应的网络栈或文件系统配额层寻找答案。

## 总结

在今天这篇文章中，我为你详细讲解了 Cgroups 从 v1 到 v2 的架构演进以及 PSI 压力感知机制，补全了容器底层隔离的另一根关键支柱。

回顾整条推演主线，我们先从三个反事实事故出发，看清了只有 Namespace 视图隔离而缺乏资源限制时，内存泄漏误杀无辜、CPU 抢占拖垮延迟与磁盘 I/O 队列互相连坐的必然性；接着剖析了 Cgroups v1「每种控制器一棵独立树」的历史架构为何在现代容器环境下彻底失灵——不仅进程归属分裂、难以非特权委托，更引发了 Page Cache 异步回写绕过 `blkio` 限流的致命归账错位；随后深入 Cgroups v2 唯一统一层级树的设计核心，通过 `/sys/fs/cgroup/` 的真实命令输出和 `memory.max` 限制实验验证了 `cgroup.controllers`、`cgroup.subtree_control` 与「非叶子节点禁止包含进程」规则，并逐一拆解了 `cpu.max` 周期限流、`memory.high` 与 `memory.max` 及 `memory.swap.max` 三级内存防线、组内 OOM 与 Kubernetes QoS 映射、五步 OOM 排查链路，以及 `io.max` 协同 `cgroup writeback` 解决异步刷盘记账的机制；最后，我们把视角落回可观测性，看懂了 PSI 的 `some` 与 `full` 指标如何把传统的「资源利用率」升级成直接度量任务停摆痛感的「压力失速信号」。

至此，我们已经搞定了进程视图的隔离（Namespace）与物理资源的约束（Cgroups）。但一个容器要真正在自己的世界里跑起来，还缺最后一件最贴身的家当：它自己的根文件系统和安装包到底从哪里来？在下一篇文章中，我会带你走进容器三大支柱的最后一块拼图：[[云原生/容器运行时与镜像原理/03 容器镜像与 rootfs——从 chroot、pivot_root 到 OverlayFS 分层机制|容器镜像与 rootfs——从 chroot、pivot_root 到 OverlayFS 分层机制]]。

## 参考资料

1. Linux Kernel Documentation. *Control Groups v2*: https://docs.kernel.org/admin-guide/cgroup-v2.html
2. Linux Kernel Documentation. *PSI - Pressure Stall Information*: https://docs.kernel.org/accounting/psi.html
3. Linux Programmer's Manual: `cgroups(7)` & `cgroup_namespaces(7)`: https://man7.org/linux/man-pages/man7/cgroups.7.html
4. Kubernetes Official Documentation. *Linux Kernel Cgroups v2* & *Resource Management for Pods and Containers*: https://kubernetes.io/docs/concepts/architecture/cgroups/
5. Kubernetes Enhancement Proposal KEP-4205, *PSI Metrics in Kubelet*: https://github.com/kubernetes/enhancements/tree/master/keps/sig-node/4205-psi-metrics
6. Facebook Engineering (Johannes Weiner). *Pressure Stall Information (PSI) Design & Cgroups v2 Writeback*: https://facebookmicrosites.github.io/psi/docs/overview
