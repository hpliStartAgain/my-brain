---
title: "03 eBPF 与动态追踪——kprobe、tracepoint 与 OFF-CPU 分析"
date: 2026-12-21
tags: [Linux, eBPF, 性能优化, 可观测性]
keywords: [eBPF, BPF verifier, BPF map, kprobe, kretprobe, uprobe, tracepoint, USDT, BCC, bpftrace, offcputime, wakeuptime, runqlat, OFF-CPU, ON-CPU, CO-RE, BTF, XDP]
aliases: [eBPF 与动态追踪, BPF 性能分析, OFF-CPU 分析, 动态追踪, eBPF 观测]
---

# 03 eBPF 与动态追踪——kprobe、tracepoint 与 OFF-CPU 分析

**摘要：**

在上一篇文章中，我为你详细讲解了 Linux 性能观测的 Counters、Tracing 与 Profiling 三层模型，也拆开了 /proc、perf、ftrace 与 strace 各自的机制和代价，最后留下了一个问题：当我们需要在内核里做自定义的过滤、关联与聚合时，ftrace 的固定触发器就不够用了。今天这篇文章，我们就来看 eBPF 如何把一小段经过验证的程序放进内核执行，从而把观测逻辑从用户态搬到事件发生的地方。我会先讲清楚 eBPF 的指令集、map 与安全模型，再依次展开 tracepoint、kprobe、uprobe 与 USDT 这几种探针的挂载机制与开销差异，随后进入 BCC 与 bpftrace 的实战模式，最后重点拆解 OFF-CPU 分析：如何用 offcputime、wakeuptime 与调度事件追踪，把线程等待锁、等待 IO、等待调度与等待网络的时间完整地找出来，并与 ON-CPU 采样拼成一张完整的时间图。读完这篇文章，你会知道 eBPF 能回答什么问题、为这份能力要付出什么代价，以及在生产环境里应该遵守哪些边界，也能在输出不符合预期时判断是探针选错了、map 配错了，还是问题根本不在这一层。

## 从包过滤器到内核虚拟机：为什么需要把程序放进内核

在上一篇文章中，我为你详细讲解了 [[Linux/性能工程/02 性能观测体系——Counters、Tracing、Profiling 与 proc、ftrace、strace|性能观测体系]]，我们把观测工具分成了计数器、采样与追踪三层，也看到 ftrace 已经能通过 tracepoint 过滤和事件触发器在内核里完成相当多的条件记录。

不过 ftrace 的能力有一个很明确的天花板：它的过滤条件是事件字段上的简单表达式，它的动作是预定义好的 traceoff、stacktrace、hist 等少数几种，它能回答「某个事件在什么条件下发生」，却很难回答「统计每个进程的 I/O 延迟分布」「把请求的开始与完成配对后再按连接聚合」这类需要自定义状态与计算的问题。

你当然可以把每一个事件都输出到用户态，再让用户态程序去关联和统计，但这条路在高事件率下走不通：一个每秒十万次 I/O 的系统，如果每次 I/O 都生成一条完整记录并唤醒用户态读取，光是内核到用户态的数据搬运与上下文切换就会消耗掉可观的 CPU，观测本身变成了系统里最大的负载。

所以问题的本质并不是「能不能记录事件」，而是「事件的处理应该发生在哪里」：如果能让用户定义的程序直接在内核里运行，在事件触发的那一刻就完成过滤、配对与聚合，用户态只需要定期读取几十个直方图桶或计数，那么高频事件的观测成本就会被压到生产环境可以接受的范围。

这个想法并不是 Linux 首创的，它的源头是 1993 年 USENIX Winter 会议上的论文《The BSD Packet Filter》，作者 Steven McCanne 与 Van Jacobson 为了让 tcpdump 在高流量网络上过滤抓包，设计了一种在内核里执行过滤程序的虚拟机。

经典 BPF 的寄存器模型很简陋，只有累加器 A 与索引寄存器 X 两个 32 位寄存器，指令集只支持有限的算术、跳转与加载操作，它的任务就是在网卡收到包时快速判断「这个包要不要复制给用户态」，从而避免把大量不匹配的包搬到用户态再丢弃。

到了 2014 年，Alexei Starovoitov 在 Linux 3.15 中引入了扩展版 BPF，也就是今天说的 eBPF，它把寄存器扩展到十个 64 位寄存器，增加了 map 这种内核态键值存储，并把可挂载的事件源从网络包扩展到 kprobe、tracepoint、uprobe 与 perf event。

经典 BPF 与 eBPF 的差别可以用一张图来概括：前者是一个只做包过滤的无状态过滤器，后者则是一个能读写 map、能调用辅助函数、能挂载到多种事件源的内核虚拟机。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph CLASSIC["经典 BPF：1993 年，包过滤"]
        PKT["网络包到达"] --> CBPF["BPF 字节码：A、X 两个寄存器<br/>只做匹配判断"]
        CBPF -->|"匹配"| TCPU["复制到用户态 tcpdump"]
        CBPF -->|"不匹配"| DROP["内核直接丢弃"]
    end
    subgraph MODERN["eBPF：2014 年起，内核可编程"]
        EV["事件源：tracepoint、kprobe、uprobe、perf event"] --> EBPF["eBPF 程序：10 个 64 位寄存器<br/>512 字节栈、辅助函数"]
        EBPF -->|"读写"| MAP["BPF map：hash、array、ringbuf"]
        MAP -->|"定期读取"| USER["用户态工具：BCC、bpftrace、libbpf"]
        EBPF -->|"有界执行"| RET["返回 0 或向用户态推送事件"]
    end

    classDef classic fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef modern fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef data fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    class PKT,CBPF,TCPU,DROP classic
    class EV,EBPF,USER,RET modern
    class MAP data
```

如上图所示，eBPF 并没有改变「程序必须安全、必须有界」这条底线，它只是把可编程的范围从包过滤扩展到了整个内核观测面，让你可以针对具体问题写一小段内核态逻辑，再把结果通过 map 交给用户态。

有了 map，eBPF 程序就具备了跨事件记忆的能力：可以在 I/O 发起时以请求标识为键记下时间戳，在 I/O 完成时取出时间戳计算延迟并累加到直方图，整个过程只有两次探针触发和若干次 map 读写，没有任何用户态参与。

从程序类型上看，eBPF 并不只有一种形态：挂在内核函数上的 kprobe 程序、挂在静态事件上的 tracepoint 程序、挂在网卡驱动上的 XDP 程序、挂在 cgroup 或 LSM 钩子上的程序，都使用同一套指令集与验证框架，但各自能调用的辅助函数与能访问的数据并不相同。

决定一段程序能做什么的，是加载时声明的程序类型（program type）与挂载类型（attach type）：同一条读取 task_struct 的指令，放在 tracing 程序里可能被允许，放在 socket filter 程序里就会被拒绝，因为验证器会按照类型检查上下文访问范围与辅助函数白名单。

**eBPF 真正改变的不是能追踪什么，而是事件在哪里被处理。** 传统的 ftrace 与 perf trace 把事件送到用户态再加工，eBPF 把加工提前到了内核态，于是数据传输量从「每个事件一条记录」缩减成了「每个周期一次聚合结果」；关于 perf 采样与 ftrace 的基础机制，我在上一篇文章里已经讲过，这里不再重复。

需要提前说明的是，eBPF 并不是 ftrace 与 perf 的替代品：perf 依然擅长基于 PMC 的采样剖析，ftrace 依然擅长零配置的函数调用链分解，eBPF 擅长的是自定义事件源、内核态过滤与有状态聚合；三者共同构成了 Linux 性能观测的完整工具箱，这也是为什么很多生产工具会把 perf 采样与 eBPF 事件聚合放在同一条时间线上看。

## 安全模型：验证器、JIT 与能力边界

要让内核执行用户提供的代码，第一个必须回答的问题就是：如果这段代码写错了，会不会把内核弄崩？eBPF 的答案不是信任使用者，而是在加载之前用验证器（Verifier）对字节码做一次静态审查。

验证器做的事情，是模拟执行程序的每一条指令，维护每个寄存器的类型与取值范围、每个栈槽是否初始化、每个指针能指向哪类对象，并在遇到无法证明安全的操作时直接拒绝加载。

它的检查大致分为几个层面：控制流上不允许无法证明有界的循环，早期内核干脆禁止循环、程序只能展开，Linux 5.3 之后才支持有界循环；寄存器上区分标量与不同类型的指针，不允许把指针当整数做任意运算，也不允许解引用未经验证的指针；内存上检查栈访问是否越界、map 的键值大小是否匹配、辅助函数参数是否合法。

这套检查是保守的：它宁可拒绝一个逻辑正确的程序，也不放过一个它无法证明安全的程序，所以初学者几乎都会被验证器的报错折磨过，而正确的应对方式不是和它对抗，而是把边界检查写清楚、把复杂控制流拆简单，再学会读懂 verifier log 指出的是哪一条指令、哪一个寄存器状态不满足要求。

**验证器的工作方式不是证明程序正确，而是拒绝一切它无法证明安全的操作。** 一旦你想明白了这一点，写 eBPF 程序的心态就会从「为什么它又拒绝我」变成「我要如何向它证明这个访问不会越界」，这也是阅读内核 BPF 文档与 BCC 源码时最有用的心智模型。

验证器还会检查程序的资源上限：eBPF 程序的栈只有 512 字节，不能动态分配内存，循环必须有可证明的边界，辅助函数调用次数与指令复杂度也有预算；这些约束共同保证了一段程序在有限时间内结束，不会把内核线程卡死。

当你被验证器拒绝时，最有用的工具是 verifier log：它会把每条指令执行后的寄存器状态与拒绝原因打印出来，配合 `bpftool prog load` 或 BCC 的调试输出，你能精确看到是哪一次指针运算越界、哪一个分支的状态不可达；读懂这段日志，是 eBPF 开发从照抄模板走向独立排错的分水岭。

```c
/* 一个最小化的 eBPF kprobe 程序示意：libbpf 风格，需要 BTF 与 vmlinux.h */
struct {
    __uint(type, BPF_MAP_TYPE_HASH);
    __type(key, u32);
    __type(value, u64);
    __uint(max_entries, 10240);
} start SEC(".maps");

SEC("kprobe/vfs_read")
int trace_vfs_read(struct pt_regs *ctx)
{
    u32 key = bpf_get_current_pid_tgid() >> 32;
    u64 ts = bpf_ktime_get_ns();
    bpf_map_update_elem(&start, &key, &ts, BPF_ANY);
    return 0;
}
```

上面这段程序只做了一件事：在进入 vfs_read 时把当前进程的 PID 与当前时间写入 start 这个 hash map，它没有解引用任何用户指针，也没有无界循环，因此验证器很容易证明它不会越界；如果你在这里直接读取一个裸地址或者把 map 的 value 指针拿来偏移，验证器就会立刻拒绝加载。

验证通过之后，eBPF 字节码会被 JIT（Just-In-Time）编译器翻译成目标架构的本地机器码，x86_64、arm64、s390 与 riscv 都有对应的 JIT 后端；JIT 的意义在于让探针触发时的执行速度接近原生代码，否则每次事件都要解释执行字节码，低开销就无从谈起。

把加载流程画成一张图，你会更清楚验证器、JIT 与 map 之间的关系。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    SRC["eBPF 源码或 bpftrace 脚本"] -->|"Clang 或 bpftrace 编译"| OBJ["eBPF 字节码 ELF"]
    OBJ -->|"bpf(BPF_PROG_LOAD)"| VER["验证器：控制流、寄存器类型、内存与循环检查"]
    VER -->|"验证失败"| REJ["拒绝加载并返回 verifier log"]
    VER -->|"验证通过"| JIT["JIT 编译为本地机器码"]
    JIT -->|"挂载到事件源"| ATT["tracepoint、kprobe、uprobe、perf event"]
    ATT -->|"事件触发"| RUN["执行 eBPF 程序，读写 map"]
    RUN --> MAP["BPF map：计数器、直方图、ringbuf"]
    MAP -->|"mmap 或 bpf() 读取"| TOOL["用户态：BCC、bpftrace、libbpf"]

    classDef user fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef kernel fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef data fill:#6272a4,stroke:#8be9fd,color:#f8f8f2
    classDef err fill:#ff5555,stroke:#ff5555,color:#f8f8f2
    class SRC,OBJ,TOOL user
    class VER,JIT,ATT,RUN kernel
    class MAP data
    class REJ err
```

如上图所示，一个 eBPF 程序从源码到运行要经过编译、验证、JIT 与挂载四道关，验证器处在最关键的入口位置，它决定了这段代码有没有资格进入内核；而 map 则是内核态程序与用户态工具之间唯一的共享状态通道。

接下来是第三道防线：能力约束。加载大多数类型的 eBPF 程序需要 CAP_BPF，挂载与性能监控相关的追踪程序还需要 CAP_PERFMON，这两个能力是 Linux 5.8 才拆分出来的，在此之前通常需要更宽泛的 CAP_SYS_ADMIN；在容器里，这意味着你不能指望普通容器随意加载 BPF 程序。

内核还提供了 `kernel.unprivileged_bpf_disabled` 这个开关，很多发行版把它设为 1 或 2，用来禁止非特权用户加载 BPF 程序，其中 2 表示在重启之前都不可再打开，这是对 eBPF 攻击面的直接收紧。

为什么内核要这么谨慎？因为 eBPF 本身也是内核攻击面的一部分：验证器与 JIT 曾经多次被曝出边界追踪或寄存器处理上的漏洞，例如 CVE-2020-8835 与 CVE-2021-3490 都曾被用来从普通用户提权到内核，攻击者只需构造一段特制的 BPF 字节码。

所以生产环境对 eBPF 的管控必须是双向的：一方面允许受控的观测工具运行，另一方面禁止来源不明的 BPF 程序加载，并通过 `unprivileged_bpf_disabled`、LSM 策略与最小权限授权来限制谁能调用 bpf() 系统调用。

从另一个角度看，eBPF 的追踪程序虽然能读内核数据，却仍然受到验证器的约束：它不能随意修改内核数据结构，不能阻塞睡眠，不能调用任意内核函数，只能调用白名单里的辅助函数；**BPF 程序可以读内核，却不能随意写内核。** 这句话概括了 eBPF 安全模型的核心边界，也解释了为什么观测型 BPF 程序相对内核模块要安全得多。

## 探针体系：tracepoint、kprobe、uprobe 与 USDT

验证器保证了程序安全，但程序总得挂在某个地方才能被触发，这就是探针（probe）要解决的问题；eBPF 的观测能力边界，很大程度上由它能挂载的事件源决定。

从稳定性与灵活性两个维度看，探针可以分成静态插桩与动态插桩两类：tracepoint 与 USDT 是开发者预先埋在代码里的静态探针，名字与字段由代码作者维护；kprobe 与 uprobe 则是运行时在任意函数入口或返回处动态插下的断点，不需要代码作者配合。

tracepoint 是内核里最值得优先考虑的观测点，它由 TRACE_EVENT 宏在内核源码中定义，事件格式在 `/sys/kernel/tracing/events/<子系统>/<事件>/format` 里给出，挂载它的 eBPF 程序拿到的是结构化字段而不是裸寄存器。

除了带格式化字段的普通 tracepoint，eBPF 还能挂载 raw tracepoint，它把事件参数以原始寄存器或指针的形式传进来，省去了 tracepoint 字段格式化的一部分开销，适合为 libbpf 工具提供稳定且更轻量的事件源；普通 tracepoint 的优点则是字段语义清晰、跨版本可读。

不过 tracepoint 的覆盖范围取决于内核开发者在哪里埋了点：调度、块设备、网络与系统调用这些主干路径覆盖得很好，但你想看的某个业务相关的内核函数很可能没有 tracepoint，这时就需要 kprobe 出场。

kprobe 的工作方式是在目标函数的入口地址上做手脚：内核保存该地址的原始指令，把它替换成一条断点指令（x86 上是 int3，arm64 上是 brk），当 CPU 执行到这里时触发异常，异常处理器检查该地址是否挂了 kprobe，若有就执行对应的 pre_handler 与 eBPF 程序，然后单步执行被替换的原始指令，最后恢复断点。

返回探针 kretprobe 则更复杂一些：它在函数入口处把栈上的返回地址替换成一个 trampoline 地址，函数返回时跳到 trampoline 并触发 eBPF 程序，读取返回值之后再跳回真正的返回地址；这个机制让测量内核函数耗时成为可能，但也会给栈回溯与某些特殊函数带来约束。

kprobe 的灵活性很高，代价是它绑定了内核函数名与内核版本：不同版本之间函数可能改名、内联或者被加进黑名单，脚本因此失效；某些标记了 noinstr 或处于 kprobe 禁用区域的函数也不能挂载，调试前可以先查看 `/sys/kernel/debug/kprobes/blacklist` 与 `available_filter_functions`。

kprobe 还有一个需要提前知道的细节：被插桩的函数不能处于 kprobe 自身的黑名单或 noinstr 区域，否则注册会直接失败；在虚拟化或某些安全加固内核上，可探测的函数范围也可能被限制，遇到挂载失败时先查黑名单与内核日志，再去怀疑脚本语法。

uprobe 是 kprobe 在用户态的对偶物，它把断点打进目标进程的 ELF 映射里：内核根据符号表或文件偏移找到目标地址，把该页的指令替换成断点并从异常处理中执行 eBPF 程序，因此挂载时需要的是二进制路径与函数名（或偏移），而不是内核符号。

uprobe 的代价比 kprobe 更高，因为每一次触发都要从用户态陷入内核、执行程序再返回；它针对的是共享映射的 inode，所以当你给某个共享库里的函数挂上 uprobe 时，所有映射了这份库的进程都会在命中时执行探针，这一点在给 libc 或 libpthread 这类基础库下探针时必须提前评估。

uretprobe 负责用户态函数的返回，它同样通过修改返回地址跳入 trampoline 来触发，能够测量用户态函数的耗时，但也可能干扰尾调用优化、longjmp 与异常展开等依赖栈布局的行为。

USDT（User Statically Defined Tracing）是应用开发者主动埋设的用户态静态探针，它通过应用代码里的宏与 ELF note 标记探针位置，检测工具读取 note 找到地址，再在对应位置挂载探针；它的价值在于语义清晰、跨版本稳定，MySQL、PostgreSQL 与 Python 等软件都提供了可用的 USDT 探针。

把几种探针放在同一张图里，你会更清楚它们各自站在代码的哪个位置。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    APP["用户态应用与共享库"] --> USDT["USDT：应用预先埋好的静态探针"]
    APP --> UP["uprobe、uretprobe：按 ELF 符号或偏移动态插桩"]
    APP -->|"系统调用指令"| SYSCALL["syscall 指令进入内核"]
    SYSCALL --> TP1["syscalls tracepoint：sys_enter、sys_exit"]
    SYSCALL --> VFS["内核函数，例如 vfs_read"]
    VFS --> TP2["tracepoint：sched、block、net 等静态事件"]
    VFS --> KP["kprobe、kretprobe：函数入口与返回的动态断点"]
    KP --> EBPF["eBPF 程序"]
    UP --> EBPF
    USDT --> EBPF
    TP1 --> EBPF
    TP2 --> EBPF
    EBPF --> MAP["BPF map 与 ringbuf"]
    MAP --> OUT["用户态 BCC、bpftrace 输出"]

    classDef user fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef kernel fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef data fill:#6272a4,stroke:#8be9fd,color:#f8f8f2
    class APP,SYSCALL user
    class USDT,UP,TP1,VFS,TP2,KP,EBPF kernel
    class MAP,OUT data
```

如上图所示，tracepoint 与 USDT 是代码作者留好的门，kprobe 与 uprobe 是你在任意位置敲开的窗；门更稳定、更省事，窗更灵活、也更容易因为版本变化而失效。

从工程选择上看，一个简单的原则是能用 tracepoint 就不用 kprobe，能用 kprobe 就不用 uprobe：静态探针的字段有 ABI 保证、开销更低；动态探针虽然能打到任何函数，但每一次触发都有异常处理或特权级切换的成本，而且依赖符号信息。

| 探针类型 | 挂载位置 | 稳定性 | 典型开销 | 常见用途 |
| :--- | :--- | :--- | :--- | :--- |
| tracepoint | 内核预埋静态事件 | 较高，字段随内核演进但位置固定 | 低，几十到数百纳秒 | 调度、块 IO、网络、系统调用 |
| kprobe/kretprobe | 任意内核函数入口或返回 | 低，依赖函数名与内核版本 | 中，百纳秒到微秒级 | tracepoint 未覆盖的内核函数 |
| uprobe/uretprobe | 用户态函数入口或返回 | 依赖应用版本与符号表 | 较高，通常微秒级 | 用户态函数耗时与参数观测 |
| USDT | 应用预埋静态探针 | 高，由应用维护 | 低 | 数据库查询、语言运行时事件 |

这张表里的开销只是数量级参考，真正的开销取决于 CPU、内核配置、探针数量与 eBPF 程序本身的复杂度；但「静态探针开销低且稳定、动态探针灵活但更贵」这个排序，在绝大多数场景下都成立。

要查看系统里有哪些探针可用，bpftrace 提供了非常方便的列举能力，你不需要先去翻内核源码就能知道哪些 tracepoint 与函数可以挂。

```bash
# 列出调度相关的 tracepoint
$ bpftrace -l 'tracepoint:sched:*'
# 列出名称以 vfs_ 开头的内核函数探针
$ bpftrace -l 'kprobe:vfs_*'
# 列出某个用户态二进制里的可探测符号
$ bpftrace -l 'uprobe:/usr/bin/bash:*' | head
```

上面这几条命令只是探测手段的地图，真正决定观测质量的仍然是你对代码路径的理解：只有先知道一次请求会经过哪些函数、在哪些点会睡眠或排队，你才能把探针挂在正确的位置上。

需要补充的是，内核版本不同，符号名也可能不同：现代内核的 open 系统调用路径已经从 `do_sys_open` 改成了 `do_sys_openat2`，如果你按照旧脚本里的函数名下探针，就会得到「symbol not found」；在写 kprobe 脚本前，用 `grep` 查一下 `/proc/kallsyms` 或者先运行一次 perf probe，比凭记忆写函数名可靠得多。

**tracepoint 稳定而受限，kprobe 灵活而脆弱的这种分工，正是静态插桩与动态插桩的边界。** 理解了这一层，你在写任何动态追踪脚本时都会先问一句：这个探针位置会随内核或应用升级消失吗，如果会，我有没有一个稳定的 tracepoint 作为退路。

## BPF map 与工具链：从 BCC 到 bpftrace

探针解决了「在哪里执行」，验证器解决了「能不能执行」，接下来要解决的是「执行结果放在哪里」——答案就是 BPF map。

BPF map 是一种驻留在内核里的键值存储，eBPF 程序可以在事件触发时读写它，用户态工具再通过 bpf() 系统调用读取或修改它；它可以是普通哈希表、固定长度数组、每个 CPU 一份的哈希或数组、带 LRU 淘汰的哈希表，也可以是用于事件推送的 ringbuf 或 perf event array。

不同 map 类型对应不同的问题：统计每个 PID 的调用次数用 hash 或 per-CPU hash；维护全局计数器用 array；防止状态无限增长用 lru_hash；把事件逐条推给用户态用 ringbuf（Linux 5.8 引入）或更早的 perf_event_array；保存调用栈则用 stack trace map。

其中 per-CPU map 值得单独讲一句：普通 hash map 在多核高频写入同一个键时，原子操作会让不同 CPU 争抢同一条缓存行，形成所谓的 cache line bouncing；per-CPU map 为每个 CPU 保存一份独立副本，写入时不需要跨核同步，读取时再把所有副本汇总起来。

事件推送通道的选择同样影响开销：早期工具用 perf_event_array 为每个 CPU 维护环形缓冲区，用户态需要轮询或等待唤醒并解析每条记录；ringbuf 从 Linux 5.8 开始提供更紧凑的共享环形缓冲区，支持多生产者提交与更低的拷贝成本，新工具在有条件时通常优先选择它。

**per-CPU map 把跨核竞争换成了读取时的一次汇总。** 这个设计在统计调度切换、网络包这类高频事件时几乎是标配，你在 BCC 与 bpftrace 的工具输出里看到 `@count` 能被快速累加，背后往往就是 per-CPU map 在支撑。

map 的另一个常被忽略的工程问题是容量与量程：hash map 设得太小，高频键值会被不断覆盖或淘汰，统计结果失真；LRU map 设得太小，连接级别的状态会还没到期就被挤掉；直方图的桶范围设得太窄，超出上限的样本会全部堆进最后一个桶，长尾信息就消失了。

所以看到直方图最后一个桶的计数异常高时，不要急着下结论，先怀疑样本是不是超出了量程；看到 map 的输出里键的数量异常少，也要先确认 `max_entries` 是否成了瓶颈，这是很多 eBPF 脚本给出错误结论的隐性原因。

eBPF 程序并不是凭空操作内存，它只能调用内核提供的一组合法辅助函数（BPF helper），例如获取当前时间的 `bpf_ktime_get_ns()`、获取当前进程标识的 `bpf_get_current_pid_tgid()`、读取进程名的 `bpf_get_current_comm()`、读写 map 的 `bpf_map_lookup_elem()` 与 `bpf_map_update_elem()`、采集栈回溯的 `bpf_get_stackid()`，以及向用户态推送数据的 `bpf_perf_event_output()` 或 `bpf_ringbuf_output()`。

这组辅助函数加上 map，构成了 eBPF 的「标准库」；理解它们之后，你就会发现 BCC 与 bpftrace 里的那些工具，本质上都是把「选探针、调 helper、读写 map、用户态格式化输出」这几步组合成了不同模板。

BCC（BPF Compiler Collection）是 eBPF 的主要工具链之一，它用 C 写内核态 BPF 程序、用 Python 或 C 写用户态前端，并在运行时借助 Clang/LLVM 把 C 代码编译成字节码加载进内核；它自带大量预构建工具，通常安装在 `/usr/share/bcc/tools/` 下。

BCC 的优点是工具齐全、开箱即用，缺点也很明显：运行时编译意味着目标机器需要安装内核头文件与 LLVM 依赖，首次运行会有秒级编译延迟，跨机器分发时环境问题难以排查；为了缓解这个问题，BCC 仓库后来维护了一套基于 libbpf 重写的 libbpf-tools，把编译提前到发布阶段。

bpftrace 则把 eBPF 的写法压缩成了一种类似 awk 的 DSL：一段程序由「探针 / 过滤条件 / 动作」三部分组成，支持内置变量与聚合 map，几行就能写出一个自定义追踪脚本，非常适合临时排查与快速验证假设。

一个典型的 bpftrace 程序结构是这样的：探针写在最前面，斜杠里是过滤条件，花括号里是动作，`@name[key]` 会自动把值按 key 聚合，程序结束时打印结果；它屏蔽了大部分 BPF C 的样板代码，但编译出来的仍然是同一种 eBPF 字节码，经过同样的验证器。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    SCRIPT["bpftrace 脚本或 BCC 工具"] -->|"编译"| BYTE["eBPF 字节码"]
    BYTE -->|"bpf() 加载"| VER["验证器"]
    VER -->|"JIT"| NATIVE["本地机器码，挂载到 probe"]
    NATIVE -->|"事件触发"| EXEC["执行：过滤、读字段、更新 map"]
    EXEC --> MAP["BPF map：计数、直方图、时间戳表"]
    MAP -->|"定期读取与清零"| USER["用户态：格式化打印或生成火焰图"]

    classDef user fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef kernel fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef data fill:#6272a4,stroke:#8be9fd,color:#f8f8f2
    class SCRIPT,USER user
    class BYTE,VER,NATIVE,EXEC kernel
    class MAP data
```

如上图所示，BCC 与 bpftrace 只是前端不同，最终跑在内核里的都是经过验证与 JIT 的 eBPF 程序，图省事用预构建工具、图灵活写临时脚本，两者并不冲突。

无论用哪个前端，自定义追踪的脚本大多可以归结为四种模式：时间戳配对测延迟、按维度聚合 Top-N、条件触发采样，以及用直方图看分布，掌握这四种模式比背 80 个工具的用法更有用。

脚本的收尾方式也值得掌握：bpftrace 的 END 块在程序退出时执行，可以用 `print(@map, 10)` 输出 Top-N；`interval:s:5 { ... }` 可以周期性地打印并 `clear(@map)`，把长时间运行时的输出切成窗口，避免一次性打印太多数据。

第一种模式是时间戳配对：入口探针记下开始时间，返回探针用当前时间减去开始时间，再把差值写入直方图；这里的核心是 key 的选择，同一线程串行调用可以用 tid 做 key，同一时刻可能有多个并发请求的路径就要用请求指针或请求标识做 key，用错 key 会让配对结果互相覆盖。

```bash
# 用 kprobe 与 kretprobe 配对，统计 vfs_read 的延迟分布
$ bpftrace -e '
kprobe:vfs_read { @start[tid] = nsecs; }
kretprobe:vfs_read /@start[tid]/ {
    @lat_us = hist((nsecs - @start[tid]) / 1000);
    delete(@start[tid]);
}'
```

上面这段脚本用线程 ID 作为 key，在进入 vfs_read 时记录纳秒时间戳，返回时取出时间戳做差并写入以微秒为单位的直方图；这段脚本假设同一线程不会并发进入 vfs_read，如果存在递归调用，就需要把 key 换成调用栈深度或者直接使用函数参数里的请求结构体指针。

第二种模式是按维度聚合 Top-N：在探针里把进程名、文件名、目标地址或系统调用号作为 map 的 key，做 count 或 sum，程序结束时排序打印，适合回答「谁在频繁打开这个文件」这类归属问题。

```bash
# 统计每个进程打开的文件路径，按打开次数排序
$ bpftrace -e '
tracepoint:syscalls:sys_enter_openat /comm == "java"/ {
    @opens[str(args->filename)] = count();
}'
# 退出时按次数排序查看 Top 10
$ bpftrace -e '
tracepoint:syscalls:sys_enter_openat { @opens[str(args->filename)] = count(); }
END { print(@opens, 10); }'
```

这两段脚本追踪的是 `sys_enter_openat` 这个 tracepoint，`args->filename` 是用户态字符串指针，需要用 `str()` 从用户地址空间读出来；它不会暂停目标进程，也不需要 ptrace，因此比在生产环境挂 strace 安全得多，但如果你追踪的是系统里所有进程的高频 open 调用，仍然要先评估事件率并限定时间窗口。

第三种模式是条件触发采样：平时只做轻量计数，只有满足阈值条件（例如延迟超过 10 毫秒、返回值表示错误、特定进程名匹配）时才打印详细上下文或调用栈，避免大量正常事件淹没问题现场。

第四种模式是直方图：`hist()` 给出以 2 为底的对数分桶，`lhist()` 给出线性分桶，它们把平均值升级成了分布，让你能看见长尾；关于为什么平均值会掩盖长尾，我在上一篇文章讨论观测模型时已经讲过，这里只需要记住：延迟问题的答案几乎总在分布尾部。

除了 kprobe，块设备上的配对追踪也常用 tracepoint：在 `block_rq_issue` 时以设备号与扇区号为 key 记录发起时间，在 `block_rq_complete` 时取出时间计算延迟。

```bash
# 统计块设备 I/O 的延迟分布
$ bpftrace -e '
tracepoint:block:block_rq_issue {
    @start[(uint32)args->dev, args->sector] = nsecs;
}
tracepoint:block:block_rq_complete /@start[(uint32)args->dev, args->sector]/ {
    @lat_us = hist((nsecs - @start[(uint32)args->dev, args->sector]) / 1000);
    delete(@start[(uint32)args->dev, args->sector]);
}'
```

这段脚本的 key 必须同时包含设备与扇区，因为不同设备上的扇区号会重复，只按扇区做 key 会让两个设备的 I/O 互相覆盖；它也提醒你，tracepoint 的字段名要以目标内核的 format 文件为准，不同版本的新增字段会让脚本需要小幅调整。

BCC 的 prebuilt 工具则可以让你不必从零写脚本：`execsnoop` 追踪新进程执行，能抓住 top 与 ps 看不到的短命进程；`opensnoop` 追踪文件打开，是 strace 在生产环境的安全替代；`biolatency` 与 `biosnoop` 分别给出块设备 I/O 的延迟分布与逐事件明细；`runqlat` 给出调度等待时间直方图；`offcputime` 与 `wakeuptime` 则负责下一章要讲的 OFF-CPU 分析。

选 BCC 还是 bpftrace，取决于你要的是「现成」还是「定制」：BCC 预构建工具开箱即用、经过社区验证，适合常见问题的快速定位；bpftrace 几行就能改出针对具体进程、具体函数、具体阈值的脚本，适合验证假设与临时分析；如果要把某段逻辑长期化、产品化，再考虑用 libbpf 写成独立工具。

使用这些工具时有一个共同的纪律：先确认内核版本与 BTF 支持，再确认权限，最后用 `timeout` 或 Ctrl-C 限定时间窗口；bcc-tools 的预装与环境验证应当在上线前完成，而不是等事故发生后再装。

**BPF map 让一次事件触发的程序，拥有了跨事件记忆的能力。** 从「记录时间戳」到「配对计算延迟」，再到「按维度聚合分布」，eBPF 观测的几乎所有范式都建立在 map 之上；而在这套能力里，最能体现 eBPF 独特价值的，恰恰是那些传统采样工具看不到的等待时间。

## OFF-CPU 分析：线程不在 CPU 上的时间去哪儿了

到目前为止，我们讨论的 perf 采样与大部分 on-CPU 火焰图，回答的都是同一个问题：线程在 CPU 上执行时，时间花在了哪些函数里。

但一个请求的总延迟并不只由 on-CPU 时间构成：线程等锁、等磁盘 I/O、等网络响应、等调度器把它重新放上 CPU，这些时间里线程根本不在任何 CPU 上运行，采样工具自然也就采不到它。

为什么采样采不到？因为 perf 的采样由硬件计数器溢出或定时器中断触发，中断发生在某个正在运行的 CPU 上，内核记录的是「此刻这个 CPU 上正在运行谁的调用栈」；一个睡着了、被从运行队列摘下去的线程，不会出现在任何 CPU 上，也就不可能被采到。

于是在 on-CPU 火焰图上，等待时间表现为一片空白：火焰图看起来「没有热点」，CPU 利用率也不高，可 P99 延迟却高得离谱；这不是 perf 的 bug，而是采样机制的固有盲区，它只能观测运行态，看不到睡眠态。

要补上这块盲区，就需要换一种驱动方式：不再按时间采样，而是在每次线程被调度出去和重新被调度上来时记录时间戳与调用栈，等线程回到 CPU 时用时间差算出它离开 CPU 的时长，再按调用栈聚合，这种方法就叫 OFF-CPU 分析。

OFF-CPU 分析由 Brendan Gregg 系统化推广，它的核心是 `sched_switch` 这个 tracepoint：当 prev 任务被换出时，如果它的状态不是 TASK_RUNNING（说明它不是被抢占，而是主动或被动睡眠），就记录当前时间与调用栈；当它作为 next 任务被换入时，取出记录的时间做差，就得到了这一段 OFF-CPU 时间。

把线程的状态变化放到时间轴上，你能更清楚地区分三段等待：睡眠阻塞时间、就绪后在运行队列上等 CPU 的时间、以及在 CPU 上真正执行的时间。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["线程被唤醒：sched_wakeup<br/>进入运行队列"] --> B["线程被调度上 CPU：sched_switch<br/>next_pid 命中"]
    B --> C["ON-CPU：执行指令与系统调用<br/>perf 采样可见"]
    C --> D["线程主动睡眠：sched_switch<br/>prev_state != 0"]
    D --> E["阻塞等待：锁、IO、网络或定时器"]
    E -->|"sched_wakeup"| A
    D -.->|"offcputime 统计：从换出到换入"| B
    A -.->|"runqlat 统计：从唤醒到换入"| B

    classDef run fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef sleep fill:#ff79c6,stroke:#ff79c6,color:#282a36
    classDef wait fill:#6272a4,stroke:#8be9fd,color:#f8f8f2
    class A,C run
    class D,E sleep
    class B wait
```

如上图所示，线程离开 CPU 到重新上 CPU 的这段时间，其实包含两段不同性质的等待：一段是阻塞睡眠，从换出到被唤醒；另一段是就绪等待，从被唤醒到真正上 CPU 被调度，`offcputime` 统计的是从换出到换入的总和，而 `runqlat` 只统计从唤醒到换入的运行队列延迟。

理解了这一点，你就能在排查时把「等锁/等 IO」和「CPU 不够用」区分开：如果 offcputime 的栈停在 futex 或 io_schedule，那是阻塞等待；如果 offcputime 里大量时间对应的栈是 preempted 或被抢占、同时 runqlat 很高，那才说明线程在运行队列里排队等 CPU。

BCC 的 offcputime 是最常用的 OFF-CPU 工具，它挂载 sched_switch 记录每个线程的换出时间与内核栈、用户栈，换入时累加等待时长，最后按调用栈聚合输出，如果加 `-f` 就输出 FlameGraph 需要的折叠格式。

```bash
# 采集 java 进程 15 秒的 OFF-CPU 数据，输出折叠栈
$ sudo /usr/share/bcc/tools/offcputime -p 1234 -f 15 > /tmp/offcpu.folded

# 生成 OFF-CPU 火焰图
$ ./flamegraph.pl --color=io --title="Off-CPU Time" --countname=us \
      /tmp/offcpu.folded > offcpu.svg
```

这段命令里 `-p 1234` 限定目标进程，`-f` 让输出可以直接喂给 FlameGraph，`15` 是采集秒数；生成的 OFF-CPU 火焰图与 on-CPU 火焰图长得一样，但宽度含义完全不同，读图时你要找的是最宽的等待栈，而不是最宽的 CPU 热点。

OFF-CPU 火焰图的读法是「栈底看等待类型，栈顶看业务代码」：栈底通常是 `schedule`、`futex_wait_queue`、`io_schedule` 或 `epoll_wait` 这类等待入口，告诉你线程在等什么；栈顶是你的业务函数，告诉你谁在等。

常见的阻塞栈可以归成几类：停在 `futex_wait_queue`、`do_futex` 周围的多半是等互斥锁、条件变量或 JVM 的 park；停在 `io_schedule`、`submit_bio` 或块层路径上的，是在等磁盘 I/O；停在 `epoll_wait`、`tcp_recvmsg`、`sk_wait_data` 的，是在等网络数据或下游响应；停在 `nanosleep`、`hrtimer_nanosleep`、`do_wait` 的，则可能是业务主动的定时等待或等待子进程。

先看一个典型的「CPU 不忙但延迟高」场景：一个服务 P99 延迟 500 毫秒，CPU 利用率只有 30%，GC 日志正常，磁盘指标也正常，on-CPU 火焰图上找不到任何明显热点，这时你首先该怀疑的就是 OFF-CPU 时间。

用 offcputime 采集之后，最宽的栈可能落在 `futex_wait_queue → futex_wait → __lll_lock_wait → pthread_mutex_lock` 这条路径上，说明线程的大量时间花在等一把用户态锁；下一步就要判断锁竞争是「临界区太大」还是「并发度太高」，以及到底是哪一把锁。

采集用户态栈时还需要考虑符号化：offcputime 默认会同时采集内核栈与用户栈，但用户态库需要符号表才能显示函数名，被 strip 的二进制只能显示地址；如果目标进程大量调用外部库，可以按需只用内核栈以减少采集与符号化开销，等定位到内核等待路径后再切回双栈看业务代码。

分析锁竞争时要做两面：一面是等待时间，看谁等得久；另一面是持有时间，看谁持得久；如果等待很长但每次持有都很短，说明是并发度太高、锁本身成为串行点；如果等待很长且单次持有也很长，说明临界区里做了不该做的事，比如持锁做 I/O。

用 bpftrace 对 pthread 的加锁与解锁函数做配对，可以同时看到等待与持有两类时间；下面这段脚本用锁地址作为 key，只记录超过阈值的等待，并统计持锁超时的栈。

```bash
# 追踪 glibc 的 pthread_mutex_lock 等待时间与持锁时间
# 注意：glibc 2.34 之后 libpthread 已合并进 libc，路径请用 ldd/nm 确认
$ bpftrace -e '
uprobe:/lib/x86_64-linux-gnu/libc.so.6:pthread_mutex_lock {
    @wait_start[tid] = nsecs;
    @lock_addr[tid] = arg0;
}
uretprobe:/lib/x86_64-linux-gnu/libc.so.6:pthread_mutex_lock /@wait_start[tid]/ {
    $wait_us = (nsecs - @wait_start[tid]) / 1000;
    if ($wait_us > 100) {
        @lock_wait_us[@lock_addr[tid]] = hist($wait_us);
    }
    delete(@wait_start[tid]);
    delete(@lock_addr[tid]);
}'
```

这段脚本在加锁函数入口记录时间与锁地址，在返回时计算等待耗时并写入直方图，阈值 100 微秒用来过滤掉无竞争的快速路径；实际排查时更推荐从 `futex` 相关 tracepoint 入手，因为只有真正进入慢速路径的争用才会调用 futex 系统调用，uprobe 则能看到包括无竞争快速路径在内的全部加锁调用。

要定位持锁时间最长的线程，可以把探针改挂到 unlock 上：在 lock 入口记录时间并以锁地址为 key，在 unlock 时计算持有时间，超过阈值就打印当前栈；这样你得到的不是「谁在等」，而是「谁让别人等」，两者结合才能决定是缩小临界区、拆分锁还是换无锁结构。

对于 Java 应用，BPF 看到的通常是本地库与内核里的 `futex` 调用，但要区分 `synchronized` 与 `ReentrantLock`、看到锁的持有者与对象状态，就需要 JVM 自己的工具；JFR 的锁竞争事件与 async-profiler 的 wall clock 采样模式，正好补上了应用层内部的这块盲区。

等待还有另一半：offcputime 回答「线程在哪里睡」，wakeuptime 则从唤醒者一侧回答「谁把它唤醒、它醒来后等了多久才上 CPU」，而 offwaketime 会把线程的 OFF-CPU 时间同时关联到睡眠栈与唤醒栈；在微服务场景里，目标进程睡在 `epoll_wait` 上看不出问题，但唤醒栈来自 `tcp_data_ready` 就能提示它在等待下游服务的响应。

```bash
# 按唤醒者栈聚合「从被唤醒到真正上 CPU」的延迟
$ sudo /usr/share/bcc/tools/wakeuptime -p 1234 5
# 把 OFF-CPU 时间同时按睡眠栈与唤醒栈聚合
$ sudo /usr/share/bcc/tools/offwaketime -p 1234 5
```

wakeuptime 的输出以唤醒者栈为主体，例如 `tcp_data_ready`、`io_complete` 或 `futex_wake`，并给出被唤醒任务的标识与累计唤醒延迟；它回答的是「谁触发唤醒、唤醒到运行等了多久」，而 offwaketime 的输出把唤醒栈与睡眠栈拼在一起，才能同时说明「谁在等、被谁叫醒」，被 `futex_wake` 唤醒说明在等锁，被 I/O 完成唤醒说明在等磁盘，被 `tcp_data_ready` 或软中断唤醒说明在等网络数据。

调度等待则用 runqlat 观察：它以微秒为单位统计线程从 sched_wakeup 到被调度上 CPU 的时间，画成直方图，如果直方图整体右移、出现毫秒级的长尾，就说明 CPU 竞争激烈、运行队列变长，或者是 cgroup 的 CPU 配额把线程 throttle 住了。

```bash
# 观察调度延迟分布，按 Ctrl-C 结束
$ sudo /usr/share/bcc/tools/runqlat
# 若只想看某个进程的调度延迟，可用 -p 限定 PID
$ sudo /usr/share/bcc/tools/runqlat -p 1234
```

读 runqlat 的直方图时，要看的是尾部而不是平均值：大多数线程在几十微秒内就能上 CPU，但有少量线程等了几毫秒，这些长尾就是「CPU 明明没打满，延迟却抖动」的常见来源；结合 CPU 利用率和 cgroup 统计，就能判断是物理 CPU 超卖还是配额限制。

至于「线程为何在运行队列里等」，还可以结合 CPU 亲和性与 cgroup 配额一起看：如果只有绑在少数几个核上的线程出现长尾，很可能是这几个核被其他进程或中断抢占；如果整个容器的 runqueue 延迟都高而宿主机 CPU 并不忙，就要怀疑 cgroup 的 CPU quota 导致的 throttling，这一点与调度器和 cgroup CPU 的机制是连在一起的。

OFF-CPU 分析最容易出错的地方是噪声：线程池里的空闲 worker 阻塞在任务队列上，可能一睡就是几小时，offcputime 会把这段等待全部算进去，最后图表里全是「正常空闲等待」；所以解读 OFF-CPU 数据时必须先区分「设计内的等待」与「异常的等待」。

过滤噪声的方法有三种：按进程或线程名限定范围，只观察目标服务；按阻塞时长阈值过滤，只记录超过若干微秒或毫秒的等待；按等待栈与状态过滤，重点关注 D 状态（不可中断睡眠，往往与磁盘 I/O 有关）与锁等待路径，把主动 sleep 与空闲队列等待剔除掉。

如果 BCC 的 offcputime 参数不够用，可以用 bpftrace 自己写一个最小版本的 OFF-CPU 追踪；下面的脚本只记录 java 进程、只统计持续时间超过 1 毫秒的睡眠，并在日志里带上睡眠时的内核栈。

```bash
$ bpftrace -e '
tracepoint:sched:sched_switch /args->prev_comm == "java" && args->prev_state != 0/ {
    @start[args->prev_pid] = nsecs;
    @sleep_stack[args->prev_pid] = kstack;
}
tracepoint:sched:sched_switch /args->next_comm == "java" && @start[args->next_pid]/ {
    $us = (nsecs - @start[args->next_pid]) / 1000;
    if ($us > 1000) {
        printf("tid=%d offcpu=%dus\n%s\n", args->next_pid, $us, @sleep_stack[args->next_pid]);
    }
    delete(@start[args->next_pid]);
    delete(@sleep_stack[args->next_pid]);
}'
```

这段脚本的关键点有三个：第一，用 `prev_state != 0` 判断线程是真的睡眠，而不是被抢占；第二，用 pid 作为 key，在多线程进程里它对应的是线程 ID，能区分同一个进程的不同线程；第三，把栈在换出时保存下来，因为换入时线程已经运行在别的路径上，拿到的栈不再是睡眠原因。

需要注意，sched_switch 是高频率事件，这台机器每秒可能有几十万次切换，上面这段脚本即使加了进程名过滤，仍然会在每次切换时执行一次 BPF 程序做判断，所以它适合短时间定位问题，不适合长期挂着。

把前面的工具串起来，一条完整的排查顺序大致是：先用 Counters 确认 CPU、磁盘、网络没有明显瓶颈，再用 on-CPU 火焰图排除计算热点，然后用 offcputime 找到最宽的等待栈，接着用 wakeuptime 或具体 tracepoint 确认等待来源，最后用 runqlat 判断是否只是调度排队，这条链通常能把「CPU 不忙但延迟高」收敛到锁、IO、网络或调度这四类原因之一。

把 ON-CPU 与 OFF-CPU 拼起来，才是线程完整的时间图：on-CPU 火焰图回答「算的时候在算什么」，OFF-CPU 火焰图回答「等的时候在等什么」，两者宽度相加才是请求的真实耗时；**ON-CPU 采样回答线程在算什么，OFF-CPU 分析回答线程在等什么。**

**off-CPU 火焰图的宽度不是 CPU 时间，而是等待时间。** 一个在 on-CPU 火焰图上看起来「很干净」的服务，可能在 OFF-CPU 火焰图上有一条极宽的 `futex_wait_queue`，也可能是一条很宽的 `io_schedule`；只有把两张图并排看，你才不会漏掉延迟的大头。

**OFF-CPU 分析最难的部分不是采集，而是分辨哪些等待是问题、哪些等待是设计的常态。** 线程池空闲、定时轮询、连接池等待都是合理的等待，真正要找的是那些在请求关键路径上出现、并且在健康时段不存在的等待，这也是为什么基线对照在 OFF-CPU 分析里尤其重要。

## 能力边界与生产纪律：eBPF 不是银弹

讲到这里，eBPF 的能力看上去已经很强了，但任何工具都有它依赖的内核前提与适用边界，忽略这些前提，脚本就会在老内核、老发行版或受限容器里直接失效。

eBPF 的能力是随内核版本逐步长出来的：扩展指令集在 3.15 进入内核，map 与 bpf() 系统调用在 4.x 系列补齐，kprobe 与 tracepoint 的挂载能力也在 4.x 逐步成熟；BTF（BPF Type Format）在 Linux 5.0 引入，有界循环在 5.3 得到验证器支持，ringbuf 与 CAP_BPF、CAP_PERFMON 在 5.8 出现，而真正把 CO-RE 与各类工具生态跑顺，通常要到 5.10 之后。

在目标机器上检查这些前提并不复杂：看内核版本，看 `/sys/kernel/btf/vmlinux` 是否存在，看 `/proc/config.gz` 或 `/boot/config-$(uname -r)` 里的 `CONFIG_DEBUG_INFO_BTF`、`CONFIG_BPF_SYSCALL` 与 `CONFIG_BPF_JIT` 是否打开，再看当前账号有没有加载 BPF 程序的权限。

```bash
$ uname -r
5.15.0-91-generic
$ ls -l /sys/kernel/btf/vmlinux
-r--r--r-- 1 root root 6123456 /sys/kernel/btf/vmlinux
$ sysctl kernel.unprivileged_bpf_disabled
kernel.unprivileged_bpf_disabled = 1
```

如果 `/sys/kernel/btf/vmlinux` 存在，说明内核带 BTF，很多 modern 工具可以直接基于 BTF 做类型解析；如果它不存在，基于 CO-RE 的工具大概率跑不起来，只能退回运行时编译的 BCC 模式，或者使用更早的工具链。

说到 CO-RE，就必须解释它解决的是什么问题：eBPF 程序经常要读取内核结构体字段，例如 task_struct 里的 pid 或 comm，而结构体的内存布局会随内核版本、编译配置甚至补丁变化；早期 BCC 的解法是在每台目标机器上用 Clang 和内核头文件现场编译，确保结构体偏移与目标内核一致。

CO-RE（Compile Once, Run Everywhere）把这件事拆成三部分：内核用 BTF 提供自身的类型信息，Clang 编译时把「访问了哪个结构体的哪个字段」记录成重定位信息，libbpf 在加载时读取目标内核的 BTF 并修正字段偏移，于是同一份编译产物可以在不同内核版本上加载。

CO-RE 的工程意义在于把 eBPF 程序从「每台机器现场编译的脚本」变成了「像普通二进制一样分发的程序」，今天大量 eBPF 观测产品能够以单二进制方式部署到异构集群，前提正是 BTF 与 CO-RE 的普及。

写 CO-RE 程序时，通常会先用 `bpftool` 从目标内核的 BTF 导出 `vmlinux.h`，再在代码里通过 `preserve_access_index` 让 Clang 保留字段访问的重定位信息，加载时由 libbpf 根据运行内核的 BTF 修正偏移。

```bash
$ bpftool btf dump file /sys/kernel/btf/vmlinux format c > vmlinux.h
$ head -5 vmlinux.h
#ifndef __VMLINUX_H__
#define __VMLINUX_H__
/* 由目标内核的 BTF 生成的结构体定义，供 CO-RE 程序引用 */ 
```

上面这段命令生成的是目标内核类型定义的 C 头文件，CO-RE 程序引用它之后，经过重定位就能在另一个布局相近的内核上运行；它解决的是结构体偏移的可移植性，而不是所有兼容性问题，探针挂载点与辅助函数可用性仍然需要逐版本验证。

不过 CO-RE 也有边界：它要求内核开启 BTF，且依赖 libbpf 与相应版本的 bpftool 工具链；如果你的环境里还有 4.19 这样的老内核，就只能接受运行时编译带来的内核头文件与 LLVM 依赖，或者把观测迁移到更新版本的宿主机上。

接下来是一笔必须算清楚的账：eBPF 的开销不是零。每触发一次探针，CPU 都要执行一次 BPF 程序，还要做现场保存与恢复，这个固定成本可能在几十纳秒到几百纳秒之间，探针类型与程序复杂度不同，成本也不同。

```bash
# 粗略估算：假设单次探针执行成本约 200 纳秒
# 每秒 10 万次事件：200ns * 100000 = 20ms/s，约占单核 2%
# 每秒 100 万次事件：200ns * 1000000 = 200ms/s，约占单核 20%
# 每秒 1000 万次事件：仅探针本身就会吃掉 2 个核的算力
```

上面这组算术说明了一个很朴素的事实：低频事件可以放心挂探针，高频事件哪怕单次成本很低，累积起来也会变得不可接受；如果目标事件是每个网络包、每次调度切换或每次系统调用，就必须先评估事件率，并优先使用 tracepoint、内核态过滤与 per-CPU map 聚合。

生产环境使用 eBPF 的第一条纪律，是优先选择 tracepoint 而不是 kprobe：tracepoint 稳定、字段明确、开销更低；只有当 tracepoint 覆盖不到目标函数时，才用 kprobe，并且要把函数名与内核版本绑定好，升级内核后重新验证脚本。

第二条纪律是永远不要在目标机器上使用通配符 kprobe，例如 `kprobe:*` 会尝试挂载到所有可探测函数上，瞬间生成成千上万个探针，足以把系统拖到无法响应；正确的做法是先用 tracepoint、perf 或已有工具定位到可疑函数，再用具体函数名下钻。

第三条纪律是给所有追踪加时间盒并限定过滤条件：一次线上排查通常只需要 10 到 60 秒的数据，采集完立即停止；过滤条件要写在内核侧的探针里，例如按 PID、comm 或事件字段过滤，而不是把所有事件推到用户态再由 awk 过滤。

第四条纪律是提前预装工具并验证可用性：bcc-tools 与 bpftrace 应该进入生产基础镜像，上线前用 `bpftrace -e 'BEGIN { printf("ok\n"); exit() }'` 验证加载链路，否则事故现场你只能临时装包，既慢又可能因为缺少内核头文件而失败。

第五条纪律是注意权限与合规：加载 eBPF 程序需要 CAP_BPF 与 CAP_PERFMON，在 Kubernetes 里通常要借助特权调试 DaemonSet 或宿主机登录；追踪程序能读到系统调用参数甚至用户态内存内容，属于高敏感操作，应该走审批与操作留痕，而不是当作随手可用的调试命令。

如果你在受监管的环境里运行 eBPF，除了功能验证还要保留加载记录：加载了哪个程序、挂在哪个探针、由谁在什么时间窗口加载、读取了哪些 map，这些证据与内核审计日志一起构成操作的可追溯性，也方便事后复盘观测行为对系统造成了多大扰动。

除了运行时开销，eBPF 还有几块照不到的盲区。它能看到系统调用、调度、块 I/O、网络栈这些内核行为，却看不到用户态语言运行时内部的堆布局、JIT 编译代码与锁对象；对于 JVM 这类应用，eBPF 看到的是它的「外壳行为」，JVM 堆内的对象分布、GC 细节与 Java 级锁竞争，仍然要靠 JFR、async-profiler 或语言自带的诊断工具。

用户态函数追踪还有符号与版本的限制：uprobe 依赖 ELF 符号表或固定偏移，二进制被 strip 之后只能靠偏移硬编码；JVM、V8 这类运行时在运行期把方法编译成匿名可执行内存里的代码，uprobe 无法按符号挂载这些动态代码，只能观测解释器入口或应用暴露出来的 USDT 探针。

容器场景也需要额外确认：容器里通常缺少 CAP_BPF、没有挂载 tracefs、看不到宿主机 PID namespace，想要观测节点级事件通常要在宿主机上运行工具或者授予特权调试容器；而容器的 `unprivileged_bpf_disabled`、seccomp 与 LSM 策略可能进一步限制 bpf() 调用，这些都是部署前必须验证的前置条件。

最后要提一下 eBPF 家族里与追踪性质不同的一员：XDP（eXpress Data Path）把 eBPF 程序挂在网卡驱动收包路径的最前端，在 skb 分配之前处理原始包，并且可以返回 XDP_PASS、XDP_DROP、XDP_TX 或 XDP_REDIRECT 来改变包的命运；它的定位不是观测，而是高性能网络数据面，网络路径上的完整机制我在 [[Linux/网络协议栈与套接字/07 Linux 网络包的完整收发路径——软中断、NAPI 与 XDP|Linux 网络包的完整收发路径]] 那一篇里会展开。

对性能工程师来说，XDP 的启发在于位置越靠前、观测或处理越便宜：追踪逻辑越靠近事件源，能过滤掉的数据就越多，用户态需要搬运的数据就越少；这也解释了为什么 eBPF 工具在块 I/O 与网络这些高频场景里能保持低开销，而在系统调用这类更靠后的层次上，tracepoint 事件率本身就成了瓶颈。

如果你希望把 eBPF 从「临时排查工具」推进到「持续观测」，工程化的关键同样是提前聚合：在 BPF 程序里做直方图、Top-K 或阈值采样，只把聚合结果或慢事件推到用户态，再配合符号化与存储；Pixie、Parca、Grafana Beyla 与 Cilium Tetragon 这类项目，做的就是把这条链路产品化，但前提仍然是你在临时脚本阶段已经知道该看哪些指标。

**eBPF 的低开销不是免费的，它只是把成本从每次事件转储变成了每次探针执行。** 只要事件率可控、探针选得合适、聚合放在内核里完成，它就能在生产环境里给出传统工具给不出的细节；反过来，把它当成可以随意挂满通配符探针的银弹，得到的只会是一台被观测拖慢的机器。

至于 OFF-CPU 数据里那些应用层内部的等待，比如 Java 锁、Python GIL 与运行时内存分配，eBPF 只能看到它们落到内核系统调用上的影子；把这些内核证据与 perf 采样、火焰图、语言级 profiler 拼在一起的方法，我在 [[Linux/性能工程/04 CPU 性能分析——perf、火焰图与热点定位|CPU 性能分析]]、[[Linux/性能工程/07 存储 IO 性能与 fio 方法论——从队列到设备延迟|存储 IO 性能与 fio 方法论]] 以及 [[Linux/性能工程/12 全栈性能排查实战——从告警到根因的方法论闭环|全栈性能排查实战]] 这几篇里会继续展开。

## 总结

在今天这篇文章中，我为你详细讲解了 eBPF 与动态追踪的原理、探针体系、工具链与 OFF-CPU 分析方法。

回顾整条主线，我们先从传统追踪的转储模型讲起，看到高频事件下把每条记录都送到用户态的代价，也理解了 eBPF 是如何通过十寄存器虚拟机、map 与辅助函数把过滤和聚合下沉到内核里的；接着我们拆开了安全模型，明白验证器用保守的静态分析换取了内核愿意执行用户程序的前提，JIT 让程序接近原生速度，而能力位与 `unprivileged_bpf_disabled` 则构成了权限边界。

然后我们区分了 tracepoint、kprobe、uprobe 与 USDT 四类探针：静态探针稳定但覆盖有限，动态探针灵活但要承担符号、版本与特权级切换的成本；再往后是 BPF map 与 BCC、bpftrace 的四种分析模式，时间戳配对、按维度聚合、条件触发与直方图，几乎能覆盖大多数自定义追踪需求。

最后我们把重心放到了 OFF-CPU 分析上：perf 采样只能看到正在 CPU 上运行的线程，而等锁、等 I/O、等网络与等调度的线程不会出现在采样里；通过 sched_switch 与 sched_wakeup 事件，offcputime、wakeuptime 与 runqlat 分别回答了「线程睡在哪里」「谁把它唤醒」「它等了多久才上 CPU」，再与 ON-CPU 火焰图拼在一起，才构成一张完整的请求时间图。

**eBPF 的本质，是把观测程序安全地放进内核，让数据在离事件最近的地方被压缩成结论。** 它没有取代 perf 与 ftrace，而是补上了自定义聚合与高事件率过滤那一块拼图；理解了它的安全模型、探针开销与能力边界，你才能在面对「CPU 不忙但延迟高」的线上问题时，知道该先看 on-CPU 火焰图，还是直接去翻 OFF-CPU 的等待栈。

在下一篇文章中，我们会回到 CPU 本身，结合 perf 采样、火焰图与硬件性能计数器，看看如何从一个 CPU 利用率偏高的系统里找出真正的热点函数，以及如何读懂采样数据里的错觉与噪声。

## 参考资料

1. Steven McCanne, Van Jacobson, *The BSD Packet Filter: A New Approach to User-level Packet Capture*, USENIX Winter 1993
2. Alexei Starovoitov, *BPF: A New Instruction Set Architecture*, Netdev 2.1, 2016
3. Brendan Gregg, *BPF Performance Tools*, Addison-Wesley, 2019
4. Brendan Gregg, *Off-CPU Analysis*: https://www.brendangregg.com/offcpuanalysis.html
5. Linux Kernel Documentation, *BPF Documentation*: https://docs.kernel.org/bpf/
6. Linux Kernel Documentation, *BTF (BPF Type Format)*: https://docs.kernel.org/bpf/btf.html
7. bpftrace 官方参考指南: https://github.com/bpftrace/bpftrace/blob/master/docs/reference_guide.md
8. BCC 工具集与 offcputime、wakeuptime、runqlat 文档: https://github.com/iovisor/bcc
