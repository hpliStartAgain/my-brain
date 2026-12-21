---
title: "04 CPU 性能分析——perf、火焰图与热点定位"
date: 2026-12-21
tags: [Linux, 性能优化, 可观测性, 调度]
keywords: [perf, perf_event_open, PMU, perf stat, perf record, perf report, 调用栈展开, frame pointer, DWARF, LBR, 火焰图, 差分火焰图, 热点定位, 运行队列, 调度延迟, CFS, EEVDF, cgroup CPU 限流, Java 线程映射]
aliases: [perf 与火焰图, CPU 性能分析, CPU 热点定位, perf 采样原理, 火焰图读法]
---

# 04 CPU 性能分析——perf、火焰图与热点定位

**摘要：**

在前一篇文章中，我为你详细讲解了 eBPF 如何把观测逻辑放进内核，并用 off-CPU 视角找出了线程等待锁、等待 IO 与等待调度的时间。不过当一台服务器的 CPU 利用率居高不下时，我们仍然需要回答一个更直接的问题：这些 CPU 时间究竟花在了哪个进程、哪条调用链、哪一段指令上。今天这篇文章，我们就沿着 perf 的采样机制走一遍 CPU 性能分析的完整路径：先拆开 `perf stat` 背后的 PMU 计数器与 `perf_event_open`，再讲清 `perf record` 如何在中断里捕获调用栈、`perf report` 如何把样本还原成符号，以及 frame pointer、DWARF 与 LBR 三种展开方式各自的代价。随后我们会落到火焰图的读法、差分火焰图的验证方法，以及在用户态热点、内核热点、锁竞争与短命进程里如何选择事件与参数，并说明调用栈与符号在 JIT、容器和不同内核版本下的边界。最后，我们把运行队列、调度延迟、cgroup 限流与 Java 线程映射放回 CPU 性能的整体图景，说明 perf 只能看到 on-CPU 样本，而线程在运行队列、锁与 IO 上的等待要靠调度工具与 off-CPU 分析补齐。

## 从计数器到采样：perf 如何看见 CPU 的时间去向

在前一篇文章中，我为你详细讲解了 [[Linux/性能工程/03 eBPF 与动态追踪——kprobe、tracepoint 与 OFF-CPU 分析|eBPF 与动态追踪]]，我们把线程运行在 CPU 上的时间叫 on-CPU，把线程等待锁、等待 IO 或等待调度的时间叫 off-CPU，并用探针把两者拼成完整的时间账本。

而今天这篇文章要处理的是前半本账，也就是 on-CPU 时间里到底执行了哪些代码，因为只有先把 CPU 上的热点找准，后面的优化与扩容才有意义。

在 perf 出现之前，Linux 上的 CPU 剖析主要有两条路：一条是在源码里手动插桩计时，精度高但侵入性强，还会漏掉没插桩的路径；另一条是 OProfile 这类系统级采样器，它能做硬件事件采样与热点统计，但事件模型、调用栈与工具链的整合程度都不如后来的 perf_events。

Linux 2.6.31 合入了 perf_events 子系统，把硬件性能计数器、软件事件、tracepoint 与调用栈采样收进了同一个内核框架，用户态的 `perf` 工具则随内核源码的 `tools/perf` 一起发布，很多发行版把它打包成 `linux-tools` 或 `linux-perf`，容器基础镜像里往往没有预装。

理解 perf 的第一步，是区分计数与采样这两种使用方式，因为 `perf stat` 和 `perf record` 虽然来自同一个子系统，回答的却是完全不同层次的问题。

**计数模式回答「有多少」，采样模式回答「在哪里」，两者用的却是同一套事件模型。**

现代 CPU 内部有一组硬件性能计数器，也就是 PMU（Performance Monitoring Unit），它可以对周期数、退休指令数、缓存访问与缺失、分支与分支预测失败、TLB 访问等微架构事件做硬件计数，计数动作由 CPU 在流水线里顺带完成，不需要软件逐条指令拦截。

`perf stat` 做的就是把程序运行期间这些计数器的累计值读出来，再换算成频率、比率与 IPC 这类摘要指标。

```bash
$ perf stat -e cycles,instructions,cache-references,cache-misses,\
branches,branch-misses -p 18422 -- sleep 10

 Performance counter stats for process id '18422':

    31,842,117,904      cycles                    #    3.184 GHz
    19,455,230,118      instructions              #    0.61  insn per cycle
     2,104,772,901      cache-references          #   21.048 M/sec
       387,211,544      cache-misses              #   18.40% of all cache refs
     4,120,889,331      branches                  #   41.209 M/sec
       219,774,651      branch-misses             #    5.33% of all branches

      10.0012 seconds time elapsed
```

这段输出里，`cycles` 除以采样时长给出了这颗核在这段时间里的平均频率，`instructions` 除以 `cycles` 得到 IPC（每周期退休指令数），而 `cache-misses` 与 `branch-misses` 后面的百分比分别表示缓存访问失败率和分支预测失败率。

你需要明确的是，IPC 低只说明流水线里有很多周期没有退休指令，却不直接告诉你原因，停顿可能来自缓存缺失、分支预测错误、执行单元依赖或者前端取指不足，具体归因要放到微架构计数器里去看，这也是 [[Linux/性能工程/05 CPU 微架构优化——Cache Miss、分支预测与 SIMD|下一篇微架构优化]] 的主题。

`perf stat` 还有一个常被忽略的字段 `task-clock`，它记录目标进程在多长时间里真正占用了 CPU，把它和 `seconds time elapsed` 放在一起，就能区分「进程很忙」与「进程在多核上展开得很宽」这两种情况。

当你面对的是多核服务器或线程池应用时，单个进程级别的汇总数字还会掩盖结构性差异，这时可以按核、按线程或按时间间隔打开 `perf stat` 的分组输出。

```bash
$ perf stat -a --per-core -I 1000 -e cycles,instructions -- sleep 3
$ perf stat -p 18422 --per-thread -x, -e context-switches,cpu-migrations -- sleep 10
```

第一条命令每秒按物理核输出 `cycles` 与 `instructions`，用来发现「两个核打满、其余核围观」这类负载失衡；第二条命令按线程输出上下文切换与跨核迁移，并用逗号分隔的 CSV 格式输出，方便接入监控或做二次分析。

需要提醒的是，`--per-core` 与 `-a` 会把事件打开到系统里的每个核，采样开销随核数上升，而 `-p` 的汇总开销只与目标进程的线程数相关，在线排查应当优先缩小目标范围。

事件选择上，perf 把事件源分成三类：`cycles`、`instructions`、`cache-misses`、`branches` 这类硬件事件来自 PMU，`task-clock`、`context-switches`、`page-faults`、`cpu-clock` 这类软件事件由内核的定时器或计数器维护，而 `sched:sched_switch`、`syscalls:sys_enter_futex` 这类 tracepoint 事件来自内核里的静态追踪点。

除此之外，perf 还可以通过 `perf probe` 动态挂载 kprobe 与 uprobe，把内核函数或用户态函数的入口变成事件，这就让「只统计某条错误处理路径执行了多少次」变成了可能。

```bash
$ perf list | grep -E 'cycles|context-switches|sched:sched_switch'
$ perf stat -e task-clock,context-switches,page-faults -p 18422 -- sleep 10
$ perf probe -x /usr/lib/x86_64-linux-gnu/libc.so.6 malloc
$ perf record -e probe_libc:malloc -g -p 18422 -- sleep 10
```

上面的命令先确认本机事件名称，再读取软件事件计数，最后在 libc 的 `malloc` 入口上挂了一个动态探针，这样后续采样只会记录命中 `malloc` 的次数，而不是把全部指令都看成同等权重的样本。

事件名称并不是跨机器通用的，同一段 `L1-dcache-loads` 在 Intel 上可能来自通用的 cache 事件映射，在 ARM 服务器上则可能根本不存在，所以在写进脚本或监控之前，应当先在本机用 `perf list` 确认，必要时再退回 `cycles` 与 `instructions` 这两个最常见的通用事件。

从内核接口看，perf 的每一次计数或采样都始于 `perf_event_open` 系统调用，它接收一个 `perf_event_attr` 结构体，把事件类型、事件编号、采样周期、是否排除内核态或用户态、是否继承子进程等参数告诉内核，并返回一个文件描述符。

内核为这个事件在 PMU 上分配计数器，如果需要采样还要再映射一块环形缓冲区，计数器每溢出一次就写入一条 `PERF_RECORD_SAMPLE`，进程创建、退出、映射动态库时写入 `PERF_RECORD_FORK`、`PERF_RECORD_EXIT` 与 `PERF_RECORD_MMAP`，供后面的符号解析使用。

当系统里同时打开的事件数超过 PMU 的物理计数器数量时，内核会让这些事件分时复用计数器，并用 `time_enabled` 与 `time_running` 把计数结果按比例放大，所以你在 `perf stat` 输出里有时会看到事件后面跟着 `[75.00%]` 这样的比例标记，它表示这个事件实际只被计数了四分之三的时间，而不是采样丢了四分之一。

如果要把这层关系写进自己的工具，可以直接看 `perf_event_open` 的入参，下面这段结构体只保留了最关键的字段，用来对应前面讲的计数与采样两种模式。

```c
struct perf_event_attr attr = {
    .type          = PERF_TYPE_HARDWARE,
    .config        = PERF_COUNT_HW_CPU_CYCLES,
    .size          = sizeof(attr),
    .sample_period = 1000000,       /* 计数模式用 read 取总量，采样模式每百万周期触发一次 */
    .sample_type   = PERF_SAMPLE_IP | PERF_SAMPLE_TID | PERF_SAMPLE_CALLCHAIN,
    .disabled      = 1,             /* 先创建、配置完成后再 ioctl 启用 */
    .exclude_kernel = 1,            /* 只统计用户态，对应命令行里的 :u */
};
int fd = syscall(__NR_perf_event_open, &attr, pid, -1, -1, 0);
```

`pid` 与 `cpu` 这两个参数组合出了不同的监控范围：`pid` 大于零、`cpu` 为负一表示跟踪某个线程或进程，`pid` 为负一、`cpu` 指定核号表示跟踪某个 CPU，两者都为负一才表示全系统；创建后再通过 `ioctl` 启用事件、通过 `read` 读计数或通过 `mmap` 消费环形缓冲区。

内核会把这个事件挂到目标任务的调度上下文里，任务被换下 CPU 时计数器暂停、换回时恢复，这样 `task-clock` 之类的同进程事件就不会把别的进程的周期算进来；这也是 perf 能低开销地按进程做计数的关键。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    E["事件源：PMU 硬件事件 / 软件事件 / tracepoint / kprobe"] --> C["perf_event_open 配置计数器"]
    C --> R["运行：按 period 或 freq 计数"]
    R --> O["计数器溢出或定时器到期"]
    O --> I["PMI / NMI 或 hrtimer 回调"]
    I --> S["采样：RIP、RSP、调用栈与时间戳"]
    S --> B["perf ring buffer"]
    B --> F["perf.data"]
    F --> RP["perf report / perf script"]

    classDef src fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef hw fill:#6272a4,stroke:#ff79c6,color:#f8f8f2
    classDef sw fill:#282a36,stroke:#50fa7b,color:#f8f8f2
    classDef out fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    class E,C src
    class R,O,I,S hw
    class B sw
    class F,RP out
```

如上图所示，计数模式只在最后读一次累计值，而采样模式会在每次计数器溢出时把当下的执行现场保存下来，这些样本最终汇成 `perf.data`，再由 `perf report` 或 `perf script` 翻译成人能读懂的符号与调用栈。

采样能代表时间分布，靠的是统计学里的大数定律：如果以固定频率对 CPU 当前指令指针做无偏抽样，那么某个函数落在样本里的比例，应当逼近它占用的 CPU 时间比例。

假设你在 999 Hz 下采样 30 秒，大约能拿到三万个样本，一个占 20% CPU 的函数会得到约六千个样本，统计误差已经足够小；而一个只占 0.1% 的冷函数平均只有三十个样本，相对波动很大，所以剖析的首要目标永远是先抓住占大头的那几个热点，而不是纠结某个只出现几次的窄条。

采样频率的选择是精度与开销的权衡：`perf record -F 99` 常被用于全系统在线观察，因为每秒九十九次中断对系统吞吐的影响很小；`perf record -F 999` 适合对单个进程做更细的短时采样，因为一千赫兹这类整数频率容易与 1000 Hz 的系统定时器同频，九百九十九赫兹可以让采样点在时间轴上缓慢漂移，减少系统性相位偏差。

需要注意的是，采样频率越高，每次中断里保存调用栈、写环形缓冲区的开销就越大，内核还会用 `kernel.perf_event_max_sample_rate` 限制最高频率，超过上限时会自动降频并在输出里提示，生产环境不要默认把频率拉到几千赫兹。

采样事件的选择还会影响「时间」的含义：`cycles` 按周期采样，CPU 降频或超频时相同的周期数对应的墙钟时间并不相等；如果你关心的是线程实际消耗的 CPU 时间，可以用 `task-clock` 或 `cpu-clock` 这类软件事件，代价是它们依赖定时器，精度和事件能力都不如 PMU。

权限是这条链路上的第一道现实边界，`perf_event_open` 受 `kernel.perf_event_paranoid` 约束，数值越大限制越严，很多发行版默认值在二附近，普通用户无法采样内核态或全系统事件；从 5.8 内核开始，内核把性能监控权限单独收敛成 `CAP_PERFMON` 能力，不再要求完整的 `CAP_SYS_ADMIN`。

在容器里使用 perf 时，还要同时跨过三件事：容器的 seccomp 配置是否允许 `perf_event_open`，容器是否被授予 `CAP_PERFMON` 或 `CAP_SYS_ADMIN`，以及 perf 运行在哪个 PID 命名空间里，因为容器内的 PID 与宿主机上的 PID 往往不是同一个数字。

拿到一台机器准备采样前，可以先确认当前权限与限制值，避免在一个权限受限的环境里反复怀疑命令写错。

```bash
$ cat /proc/sys/kernel/perf_event_paranoid
$ grep CapEff /proc/self/status
$ perf stat -e cycles -- sleep 1
```

如果 `perf_event_paranoid` 的值让普通用户无法采样，而 `perf stat` 只报 `Permission denied` 或事件被禁用，那么问题在权限而不在命令；生产环境应当按最小权限原则只给诊断进程或诊断容器授予 `CAP_PERFMON`，而不是把所有业务容器都放宽到 `CAP_SYS_ADMIN`。

在云主机与虚拟化环境里，PMU 往往由 hypervisor 虚拟化后再暴露给虚拟机，不同云厂商、不同实例规格开放的事件集合并不相同，有些实例只提供基础周期与指令计数，有些甚至完全不暴露 vPMU；当你看到某个缓存事件在本机不存在，或者 `cycles` 与宿主机监控的物理周期对不上时，先确认虚拟化层到底暴露了什么，而不是怀疑程序本身。

虚拟化还会让 `cycles` 的含义发生变化：guest 里的计数器通常只统计 vCPU 真正被调度到物理核上的周期，host 把 vCPU 抢占出去的时间不会计入 guest 的 `cycles`，但会体现在墙钟时间与请求延迟里，所以云上排查 CPU 问题时要把 guest 内的 `perf stat` 与宿主机的 steal time、CPU ready 类指标放在同一条时间线上看。

## perf record 与调用栈：一次采样究竟记下了什么

理解了计数与采样的区别，我们来看 `perf record` 的参数与产物，它负责把采样事件、采样频率、目标范围和调用栈配置写进 `perf.data`。

```bash
$ perf record -F 999 -e cycles:u -g -p 18422 -o /tmp/app.data -- sleep 30
$ perf record -F 99 -e cycles:u -g -C 0,1 -o /tmp/core01.data -- sleep 30
$ perf report -i /tmp/app.data --stdio --no-children | head -20
```

第一行只采集进程 18422 的用户态事件并记录调用栈，第二行只采集 CPU 0 和 CPU 1 上的事件，第三行用非交互模式查看结果，`--no-children` 让列表只显示函数自身消耗的时间。

`-p` 指定进程、`-C` 指定 CPU、`-a` 指定全系统，`--` 后面的命令则让 perf 直接跟踪一个从零启动的进程；生产环境优先用 `-p` 或 `-C`，因为 `-a` 会让每个 CPU 都按采样频率产生中断，核数越多、附加开销越大。

每次采样写入环形缓冲区的数据量取决于调用栈深度与展开方式，999 Hz 配合 DWARF 调用栈连续采三十秒，`perf.data` 达到几百 MB 并不罕见，所以采样前要留意磁盘空间，也可以用 `-m` 调整环形缓冲区页数来限制内存里的缓冲规模。

如果用户态读取速度跟不上内核写样本的速度，环形缓冲区会被覆盖，`perf report` 头部会显示 `Total Lost Samples` 的数量，一旦丢失样本占比明显，火焰图的宽度比例就不再可靠，这时应当降低采样频率或缩短采样窗口。

`perf report` 的列表里有四类关键信息：`Overhead` 是样本占比，`Shared Object` 是符号所在的二进制或内核模块，`Symbol` 是函数名，而方括号里的标记告诉你符号来源，`[k]` 表示内核符号，`[.]` 表示用户态 ELF 符号，`[unknown]` 则说明 perf 没有找到地址对应的符号。

默认的平面列表按符号聚合，适合看「哪个函数自身最耗 CPU」；加上 `--children` 后，perf 会把子调用的时间累计到父节点并额外显示 `Children` 与 `Self` 两列，`Children` 高只说明这个函数是调用路径上的关卡，真正的热点要看 `Self` 高而子树窄的叶子符号。

**调用栈能否完整展开，比采样频率更能决定火焰图的可信度。**

`perf script` 把二进制样本还原成文本，适合做二次加工，也适合核对某一条样本的原始字段；如果你想知道某个线程在采样瞬间的 `comm`、`pid`、`tid`、`cpu`、时间戳、指令指针与符号，可以让它只输出需要的列。

```bash
$ perf script -i /tmp/app.data -F comm,pid,tid,cpu,time,event,ip,sym,dso | head -20
```

这段输出的每一行对应一个样本，`ip` 与 `sym` 的组合能直接验证符号解析是否正确，`dso` 则告诉你这个符号来自主程序、某个共享库还是内核模块；当 `sym` 是十六进制地址时，问题就落到下一节的符号映射上。

调用栈展开是 perf 最容易被低估的一环，因为一个采样点只记录当下的指令指针和栈指针，内核或用户态工具必须沿着栈帧把调用者一层层找出来。

第一种方式是 frame pointer，它假设每个函数开头都把上一帧的栈基址保存在帧指针寄存器里，展开时顺着这条链往回走即可，开销最低、速度最快，前提是代码在编译时保留了帧指针；GCC 在常见的优化级别下默认会省略帧指针，把寄存器释放出来做通用用途，于是一些库的栈帧链会在这里断掉。

```bash
$ gcc -O2 -fno-omit-frame-pointer -g app.c -o app
$ perf record -F 999 --call-graph fp -p 18422 -- sleep 30
```

上面两条命令把编译选项与采集选项配成一对，只有整条调用链上的二进制都保留了帧指针，`--call-graph fp` 才能稳定地展开完整调用栈，内核栈则通常由内核自己的 ORC 展开器负责，不受用户态编译选项影响。

第二种方式是 DWARF，它读取二进制里的 `.eh_frame` 或 `.debug_frame` 信息，在采样时把用户态栈内容复制出来交给用户态展开器解析，因此不依赖帧指针编译选项，代价是每次采样的数据量更大、解析更慢，而且 perf 构建时要支持 libunwind 或 libdw 这类库。

```bash
$ perf record -F 99 --call-graph dwarf,16384 -p 18422 -- sleep 30
```

这里的 `16384` 是每次复制用户栈的字节数，默认值往往不够覆盖深调用栈，调大后能减少断栈，但会让 `perf.data` 迅速膨胀，D
DWARF 模式在生产环境通常要配合较低的采样频率。

第三种方式是 LBR，也就是 Intel 处理器上的 Last Branch Record，硬件会把最近若干次分支跳转的源地址与目标地址记录在一个小缓冲区里，perf 直接读取这段历史就能还原最近一段调用路径，开销极低且不依赖编译选项，但深度只有十六到三十二层，遇到深层递归或大量内联的代码就会被截断，而且只支持具备该硬件特性的 CPU。

| 展开方式 | 主要机制 | 典型开销 | 关键约束 |
| :--- | :--- | :--- | :--- |
| frame pointer | 沿帧指针寄存器链回溯 | 低 | 整条调用链都要保留帧指针 |
| DWARF | 复制用户栈，解析 `.eh_frame` | 中到高 | 依赖调试信息与展开库，数据量大 |
| LBR | 读取硬件分支历史记录 | 低 | 深度约 16 到 32 层，平台相关 |

把这三条路放在一起看，选择依据并不是哪个更先进，而是你的程序由谁编译、调用栈有多深、生产环境能承受多少采样开销：C 或 C++ 服务如果能把整条链的编译选项统一，frame pointer 往往是最省心的选择；第三方库或 JIT 运行时无法统一编译选项时，DWARF 更稳妥；对延迟极度敏感、又只需要短调用链的场景，LBR 才值得考虑。

采样本身还有一个物理限制，叫做 skid 或滑移：计数器在流水线里溢出到 CPU 真正触发中断并保存指令指针之间隔着几条到几十条指令，所以采到的地址可能不是溢出那一刻的指令，而是它后面一点的位置。

对「找占 30% 的大热点」来说，几条指令的滑移无关紧要，但如果你想精确比较两个只差 1% 的函数的指令级行为，普通采样就不够用了；Intel 的 PEBS 与 AMD 的 IBS 能在硬件里记录更精确的指令指针与数据地址，perf 里可以用 `cycles:pp`、`cycles:ppp` 或 `perf mem`、`perf c2c` 这类接口使用它们，前提是 CPU 和内核都支持。

符号解析是另一条容易让人困惑的链路：一个采样地址要先找到它属于哪个 DSO，再到这个 DSO 的符号表里查最近的函数，而 perf 所依赖的映射来自采样时记录的 `/proc/<pid>/maps` 与 `PERF_RECORD_MMAP`。

用户态二进制如果在发布时被 strip 掉了符号表，或者调试信息被拆进了单独的 `.debug` 包，perf 就只能显示地址或 `[unknown]`；内核符号来自 `/proc/kallsyms`，当 `kernel.kptr_restrict` 开启时普通用户看到的地址会被清零，需要相应权限或用带符号的内核镜像做解析。

容器里做符号解析还要多解决一层文件系统问题：采样发生在容器里，分析可能发生在宿主机上，而 perf 默认按采样时记录的路径去找二进制，如果这个路径在分析机器上不存在，就会得到一堆 `[unknown]`；这时可以用 `--symfs` 指向容器镜像的根文件系统，也可以用 `perf archive` 把 `perf.data` 和它引用的二进制一起打包带走。

**符号解析的本质，是把一个采样地址还原成「DSO 加函数」的唯一名字，映射链上任何一环缺失都会让样本贬值。**

把一条样本从地址走到符号的过程画出来，Linux 内核符号、用户态 ELF、JIT 代码与容器文件系统这四条分支各自依赖什么就会很清楚。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    IP["采样地址 IP"] --> M["maps 与 PERF_RECORD_MMAP"]
    M --> K{"地址落在哪个区域"}
    K -->|"内核地址"| KS["kallsyms / ORC 栈帧"]
    K -->|"ELF 用户态"| ELF["symtab / dynsym / debuginfo"]
    K -->|"匿名可执行页"| JIT["/tmp/perf-pid.map"]
    K -->|"未找到文件"| SYMFS["--symfs / perf archive"]
    KS --> R["perf report / 火焰图符号"]
    ELF --> R
    JIT --> R
    SYMFS --> R

    classDef addr fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef map fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef out fill:#50fa7b,stroke:#50fa7b,color:#282a36
    class IP addr
    class M,K,KS,ELF,JIT,SYMFS map
    class R out
```

如上图所示，内核地址依赖内核符号表，普通用户态地址依赖 ELF 符号与调试信息，JIT 地址依赖运行时额外导出的地址映射，而容器场景还多了一层「分析机能不能看到目标文件系统」的问题。

JIT 编译的语言让符号解析又难了一层，Java、JavaScript 这类运行时在匿名可执行内存里动态生成机器码，ELF 文件里并没有这些方法的符号表，perf 只能看到一段没有名字的地址。

Java 场景通常有两条路线：一条是继续用 perf，给 JVM 加上 `-XX:+PreserveFramePointer`、`-XX:+UnlockDiagnosticVMOptions -XX:+DebugNonSafepoints`，再用 perf-map-agent 生成 `/tmp/perf-<pid>.map`，把 JIT 方法的地址区间映射成方法名；另一条是直接用 async-profiler，它通过 JVM 提供的 AsyncGetCallTrace 或 JFR 采样 Java 栈，不依赖 perf 的符号表，代价是看不到 JNI 与 native 层之外的完整内核栈时，需要与 perf 互相补充。

```bash
$ java -XX:+PreserveFramePointer \
       -XX:+UnlockDiagnosticVMOptions -XX:+DebugNonSafepoints \
       -jar app.jar
$ perf-map-agent/bin/create-java-perf-map.sh 18422
$ perf record -F 999 -g -p 18422 -- sleep 30
```

上面三个命令分别让 JVM 保留帧指针并为 JIT 代码生成同名映射，把地址到方法名的对应写入 `/tmp/perf-18422.map`，然后再用 perf 采样；如果没有这份映射，火焰图上的 Java 方法只会显示成一串十六进制地址，业务与方法名完全对不上。

`/tmp/perf-18422.map` 是一个纯文本文件，每行由「起始地址、长度、方法名」组成，perf 在报告阶段读到它之后会把对应地址段的符号替换成方法名；因为 JIT 编译器会持续生成新方法，映射文件需要定期刷新，长时间采样时旧的映射文件可能缺少后编译的方法，这也是火焰图上偶尔出现半截 `[unknown]` 的原因之一。

调用栈展开还会受到内联与尾调用的影响：编译器把一个小函数内联进调用者之后，采样地址会落在调用者区间里，火焰图上自然看不到那个被内联的函数，这不是符号缺失，而是代码在机器层面已经合并；反过来，如果两个不同函数被编译器合并成一段共享代码，符号解析也可能把它们都归到同一个名字上，判断这类问题要结合反汇编或 `perf annotate` 来看。

因此，火焰图里的函数名是「采样地址对应的符号」而不是「源码里写下的每一个函数」，排查热点时既要看函数本身，也要看它所在的内联层级与编译产物，尤其是 C++ 模板、Java JIT 与 Go 运行时这类会大量生成或合并代码的场景。

## 火焰图：把调用栈摊平成一张可读的图

当调用树有几百个节点时，`perf report` 的交互式树形展开会变得难以快速浏览，因为你必须逐层展开才能知道哪条路径真正占了大头，而火焰图正是为了解决这个阅读问题而出现的。

```bash
$ perf record -F 999 -g -a -o /tmp/cpu.data -- sleep 30
$ perf script -i /tmp/cpu.data > /tmp/cpu.perf
$ FlameGraph/stackcollapse-perf.pl /tmp/cpu.perf > /tmp/cpu.folded
$ FlameGraph/flamegraph.pl --title "CPU profile" /tmp/cpu.folded > /tmp/cpu.svg
```

这四步分别是采集、导出文本、折叠相同调用栈、渲染 SVG；`stackcollapse-perf.pl` 会把每一条调用链写成 `main;handle_request;parse_json;malloc 128` 这样一行，分号分隔调用链，末尾数字是这条链出现的样本数，`flamegraph.pl` 再把这些带计数的栈渲染成矩形堆叠。

也可以把中间步骤串成一条管道，但分步保存 `.perf` 与 `.folded` 文本的好处是便于排查问题：如果图上出现大量 `[unknown]`，你会先怀疑符号表；如果同一条调用链被拆成许多断开的栈，你会先怀疑调用栈展开方式；如果折叠后的样本数远小于采样频率乘以时长，你会先怀疑环形缓冲区丢样本。

把「样本如何变成一张图」和「图上的几何形状代表什么」放在一张图里，阅读规则会更容易记住。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["perf.data 样本"] --> B["perf script 导出调用栈"]
    B --> C["stackcollapse 折叠：main;foo;bar 128"]
    C --> D["flamegraph.pl 渲染矩形"]
    D --> E["下方宽矩形：调用者"]
    D --> F["上方平顶宽矩形：自身耗时热点"]
    D --> G["上方有子矩形：只是路径，继续往上看"]
    D --> H["x 轴按栈排序合并，不是时间轴"]
    D --> I["颜色默认按函数名着色，不是语义分类"]

    classDef flow fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef rule fill:#282a36,stroke:#ffb86c,color:#f8f8f2
    class A,B,C,D flow
    class E,F,G,H,I rule
```

如上图所示，火焰图的横轴顺序来自折叠后的排序而不是采样时间，纵轴才是调用深度，矩形宽度来自样本计数，阅读时要把「宽」和「平」分开看。

读火焰图时先看三个坐标含义：横轴不是时间轴，而是把所有样本按调用栈合并后按字母顺序排列的结果，面积越宽表示这条路径的样本占比越高；纵轴是调用栈深度，下面的矩形是调用者，上面的矩形是被调用者；颜色在默认调色板里只是按函数名随机分配，并不代表用户态或内核态。

**火焰图的宽度是样本占比而不是时间轴，平顶宽矩形才是自身热点。**

真正要盯住的是平顶的宽矩形，一个矩形宽说明这条路径上的样本多，顶部平坦说明 CPU 时间主要停在这个函数自身，而不是继续被它的子函数分摊，这种平顶矩形才是优先优化的热点。

相反，一个很宽的矩形上面还叠着更高的矩形，说明它只是调用路径上的父节点，时间其实花在子调用里，沿着子矩形继续往上找，直到遇到宽而平的叶子节点，再向下回溯它是由哪条业务调用触发的。

阅读时还要注意样本量带来的统计波动：宽度小于 1% 的矩形通常不值得动手，除非你已经确认它是周期性尖刺的根因；点击矩形可以放大到该子树，搜索功能可以高亮某个函数的所有出现位置，这些交互比盯着整张图肉眼找更快。

如果只关心某个子系统的成本，可以在折叠文件里过滤出包含目标函数的栈再渲染，这样既保留了完整调用链，又把图压缩到几十个函数；`perf report` 的 `--percent-limit` 则能在文本模式里过滤掉占比太小的行。

```bash
$ grep -E 'malloc|memcpy' /tmp/cpu.folded | FlameGraph/flamegraph.pl > /tmp/alloc.svg
$ perf report -i /tmp/cpu.data --stdio --children --percent-limit 1.0 | head -30
```

这两条命令一条从火焰图侧做过滤，一条从调用树侧做过滤，前者适合快速确认某类函数的总占比，后者适合核对一个函数的 `Self` 与 `Children` 时间分别来自哪里。

颜色的语义可以被显式打开：如果希望同一函数在不同图里颜色一致，可以用 `--hash` 或 `--cp`；如果分析 Java 应用，可以用 `stackcollapse-perf.pl --all` 保留全部注释，再配合 `flamegraph.pl --color=java --hash`，这样绿色代表 Java、黄色代表 C++、红色代表用户态原生代码、橙色代表内核代码，颜色才真正变成分类信息。

火焰图也有几类固定盲区：它把不同时间点的相同调用栈合并在一起，所以你失去了时间顺序，看不到热点是持续存在还是只在某个时间窗出现；它只包含被采样事件命中的 on-CPU 样本，不包含线程等待锁与等待 IO 的时间；如果调用栈展开在半途断裂，火焰图会把同一条链拆成几座孤岛，让比例看起来失真。

如果你需要看时间维度，可以用 `flamegraph.pl --flamechart` 生成按时间排列的火焰图，它不再合并相同栈，能看出热点在时间轴上的分布；如果你需要看内核与用户态的占比，可以在 `perf report` 里按 `[k]` 与 `[.]` 过滤，或者用 `--color=java` 这类调色板结合注释来区分。

全系统采样得到的火焰图会把所有进程的栈混在一起，如果一台机器上有多个业务进程，最宽的矩形可能来自一个你并不关心的守护进程；这时要在 `perf report` 里按进程名、PID 或 DSO 过滤，或者用 `perf record -p` 重新只采目标进程，避免把不同进程的热点误当成同一条业务路径。

另一个常见问题是采样时间窗与业务周期错位：一个每分钟执行一次的全量任务在三十秒采样里可能只出现一次，火焰图上表现为一小块窄矩形，但它恰好是延迟尖刺的来源；遇到周期性问题时，应当把采样窗口拉长到覆盖完整周期，或用多个短窗口分时采样，再把时间线与监控指标对齐。

火焰图最有价值的用法之一，是把优化前后的两份样本做差分，用颜色直接显示哪些函数变宽、哪些函数变窄，这就把「我感觉快了」变成了可验证的对比。

**差分火焰图验证的是热点结构变化，绝对收益仍然要回到总 `cycles` 与总指令数上去核对。**

```bash
$ perf script -i /tmp/before.data | FlameGraph/stackcollapse-perf.pl > /tmp/before.folded
$ perf script -i /tmp/after.data  | FlameGraph/stackcollapse-perf.pl > /tmp/after.folded
$ FlameGraph/difffolded.pl -n /tmp/before.folded /tmp/after.folded | \
  FlameGraph/flamegraph.pl > /tmp/diff.svg
```

`difffolded.pl` 的 `-n` 会在两份样本总数不同时做归一化，输出的差分图以第二份文件的宽度为基准，红色表示该路径在优化后样本更多，蓝色表示样本更少；如果你希望以优化前的宽度为基准观察变化去向，可以交换两个输入并把 `flamegraph.pl` 加上 `--negate`。

差分图最容易踩的坑是控制变量不严：优化前在流量高峰采样，优化后在低峰采样，样本分布会因为负载结构变化而改变，看上去蓝色的地方可能只是流量少了；更有迷惑性的是总样本数变化，同样的函数在优化后绝对 CPU 时间下降，占比却可能因为总 CPU 下降得更快而上升，所以差分图要用同样的压测负载、同样的并发与数据量、同样的采样频率与时长来采，同时用 `perf stat` 对比总 `cycles` 与总 `instructions`。

如果差分图显示某个热点确实变窄，但旁边又长出新的红色宽矩形，说明优化只是把成本搬到了另一段代码，总收益可能远小于预期；真正有效的优化应当让总 `cycles` 下降，同时热点分布里没有明显的新增热点，这也是一直强调「改、测、对比」闭环的原因。

差分图还有一个容易被忽略的用途是定位回归：一次发布后如果总请求量没变，但业务线程的 `cycles` 上升，可以把新版本的火焰图与上一版本做差分，看看红色增量集中在哪个新引入的库或方法上，再回到对应的改动去核对；相比单张火焰图，差分图对「新出现的小热点」更敏感，因为它在旧图里没有对应宽度，一出现就会以红色显示出来。

不过差分图并不能替代统计显著性判断：一次采样里某个函数只有几十个样本，红色与蓝色可能只是随机波动，真正要看的是那些占比达到百分之几、在多次采样里都稳定出现的差异，必要时可以重复采样两到三次再做差分。

## 热点定位场景：从火焰图走到根因

火焰图只告诉你 CPU 时间在哪里，不告诉你为什么会在那里，所以实际排查时还需要结合场景、事件与调用关系去追问原因。

最常见的是用户态热点：火焰图上 `libc` 的 `malloc`、`free`、`memcpy`、`memset` 或某个 JSON 解析函数占据很宽的平顶，调用方来自业务代码里的对象创建、序列化或大块数据复制。

这类热点的根因通常不是函数本身写错了，而是调用模式在放大成本：高频小对象分配会让分配器在锁与空闲链表上打转，重复的整块拷贝可以用零拷贝或减少中间缓冲来替代，哈希碰撞严重的容器可以让一次查找退化成线性扫描，这些方向都比盯着汇编指令微调更有效。

如果你怀疑编译器没有把简单循环优化到位，可以先用 `perf stat` 看该进程的 `cycles` 与 `instructions` 比例，再结合 `perf report` 确认热点是否落在预期函数上，然后检查编译选项是否开启了优化、是否生成了向量指令、是否存在频繁的函数调用没有内联，具体的向量化与指令级判断在下一篇展开。

用户态热点还有一个常见误区是只看 `cycles` 采样：一个函数在 CPU 时间上占比不高，却可能是缓存缺失的主要来源，因为它每次访问都要等内存，累计的停顿周期被分摊到了调用链上。

```bash
$ perf report -i /tmp/app.data --stdio --no-children --sort=dso,symbol | head -20
$ perf record -F 499 -e LLC-load-misses:u -g -p 18422 -o /tmp/llc.data -- sleep 30
$ perf report -i /tmp/llc.data --stdio --no-children | head -20
```

第一条命令按 DSO 与符号汇总，先把「成本在业务代码、标准库还是内核」分开；后两条命令改为对 LLC 缺失事件采样，直接看哪些数据访问路径在制造缓存缺失，如果某个函数在 `cycles` 图里不宽、在 `LLC-load-misses` 图里却很宽，它通常属于内存访问模式问题而不是算法复杂度问题。

需要提醒的是，用硬件缓存事件采样依赖 PMU 与 perf 对该事件的支持，某些云虚拟机或 ARM 平台并不暴露这些事件；同时 `LLC-load-misses` 采样同样存在滑移，定位到函数之后还要结合源码里的数据结构与访问步长去验证，不能仅凭一个样本比例就下结论。

第二类常见场景是内核态热点：`perf report` 里出现大量 `[k]` 符号，比如 `sys_futex`、`tcp_sendmsg`、`nf_hook_slow`、`__copy_to_user`、`page_fault` 或 `schedule`。

```text
# Overhead  Command  Shared Object      Symbol
    12.31%  java     [kernel.kallsyms]  [k] sys_futex
     8.42%  nginx    [kernel.kallsyms]  [k] tcp_sendmsg
     6.18%  nginx    [kernel.kallsyms]  [k] nf_hook_slow
     4.77%  java     [kernel.kallsyms]  [k] __copy_to_user
     3.95%  java     [kernel.kallsyms]  [k] page_fault
```

这些内核函数是被应用行为触发的，读它们时要沿着火焰图向下找调用者：`sys_futex` 高往往意味着应用层锁竞争激烈，`nf_hook_slow` 高可能意味着 iptables 规则链太长，`__copy_to_user` 高说明数据在内核与用户态之间来回搬运，而 `page_fault` 高可能与内存分配模式、缺页中断或首次访问有关。

换句话说，内核态热点是症状而不是结论，真正该改的可能是应用使用系统调用的方式、网络规则的组织方式或内存分配策略，只盯着内核参数调优往往会绕远路。

**内核热点是应用行为在系统调用路径上的投影，改内核参数之前先找到是谁在触发这条路径。**

如果你面对的是系统调用层面的问题，`perf trace` 可以给出按系统调用聚合的次数、耗时与错误码，它和 strace 的差别在于主要走 tracepoint 而不是逐次 ptrace 拦截，适合先看全局分布再决定要不要做逐次追踪。

```bash
$ perf trace -s -p 18422
```

上面的命令在运行一段时间后按 Ctrl-C 结束，`-s` 会输出一张按系统调用汇总的表，你可以看到哪个调用次数最多、哪个调用的平均耗时最长；但要记住系统调用耗时里可能包含线程被调度出去的时间，要区分「系统调用本身慢」与「进了系统调用之后在等资源」，还得回到调度与 off-CPU 视图。

第三类场景是锁竞争与等待，这时火焰图会出现一个反直觉的现象：CPU 利用率并不高，火焰图里却能看到 `futex` 相关路径占了不小的比例，而请求延迟仍然很高。

原因是 `perf` 只采样正在 CPU 上运行的线程，线程在等锁时已经离开运行队列，根本不会被采样到；你看到的 `futex` 大多是竞争失败后进入内核等待的那部分系统调用，而大量在用户态自旋、在条件变量上排队或者在等待队列里睡眠的时间，需要交给 [[Linux/性能工程/03 eBPF 与动态追踪——kprobe、tracepoint 与 OFF-CPU 分析|eBPF 与动态追踪]] 里的 off-CPU 工具来补齐。

**CPU 不忙而延迟高时，继续盯着火焰图往往只会离根因更远。**

排查这类问题时，可以先用 `perf stat -e syscalls:sys_enter_futex -p <pid> -- sleep 10` 看 futex 调用频率，再用 `perf sched` 或 off-CPU 火焰图确认线程阻塞在 `futex_wait`、`io_schedule` 还是运行队列排队上，三者对应的优化方向完全不同。

验证锁竞争是否缓解也要用同一套指标：优化前记录 futex 调用次数、`context-switches`、运行队列长度与 P99 延迟，优化后在同一负载下重新采集，如果 futex 次数下降但延迟没变，说明瓶颈可能已经转移到 IO 或调度，而不是锁本身。

第四类场景是短命进程：一个只运行几百毫秒的批处理命令，在 99 Hz 下可能只获得几十个样本，火焰图几乎全是噪声。

对这类进程，`perf stat` 比采样更可靠，因为它直接读取全程累计的计数器，即使进程只跑一毫秒也能给出精确的 `cycles`、`instructions` 与缓存访问数；如果确实需要火焰图，可以提高采样频率到几千赫兹，或者把同一个命令循环运行多次再合并样本，但要注意区分进程启动阶段的动态链接器开销与真正的业务逻辑。

```bash
$ perf stat -e cycles,instructions,cache-misses,branch-misses -- ./batch_job input.dat
$ perf record -F 4999 -g -o /tmp/batch.data -- ./batch_job input.dat
$ for i in $(seq 1 10); do perf record -F 999 -g -o /tmp/run_$i.data -- ./batch_job; done
```

短命进程还有一个启动阶段陷阱：`perf record` 默认从进程第一条指令开始采样，动态链接器加载共享库、解析符号和运行全局构造函数的开销都会进入火焰图，如果业务逻辑本身只占一半时间，火焰图会被启动代码占据，这时应当在程序完成初始化后再开始采样，或者把启动开销单独统计。

第五类场景是单核瓶颈与中断分布：整机 CPU 利用率看起来只有 40%，但延迟很高，`mpstat -P ALL 1` 却显示某几个核的 `%soft` 接近打满，其他核大量空闲。

```bash
$ mpstat -P ALL 1 3
$ perf record -F 999 -ag -C 0 -o /tmp/cpu0.data -- sleep 10
$ perf report -i /tmp/cpu0.data --stdio | head -20
```

当网卡中断集中到少数核、`%soft` 持续偏高时，这些核上的业务线程会被软中断频繁抢占，调度延迟随之上升；把 `perf record` 限制在出问题的核上，再结合 `/proc/interrupts` 与中断亲和性配置，才能判断是中断分布不均、CPU 绑核不合理，还是业务线程本身在单核上串行化。

**聚合 CPU 利用率会把结构性失衡平均掉，按核看分布才能发现单核饱和与软中断集中。**

把上述场景收拢成一条排查路径，就得到下面这张判断图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S["CPU 利用率高或延迟高"] --> Q1{"CPU 利用率高吗"}
    Q1 -->|"是"| Q2{"IPC 低且缓存缺失高吗"}
    Q2 -->|"是"| M["转微架构优化：缓存、分支与 SIMD"]
    Q2 -->|"否"| P["perf record 采样用户态与内核态热点"]
    Q1 -->|"否"| Q3{"运行队列长或调度延迟高吗"}
    Q3 -->|"是"| SCH["perf sched、runqlat 与 cgroup 限流排查"]
    Q3 -->|"否"| OFF["off-CPU 分析：锁、IO 与网络等待"]
    P --> F["火焰图与差分火焰图验证"]
    SCH --> F
    OFF --> F

    classDef start fill:#ff79c6,stroke:#ff79c6,color:#282a36
    classDef check fill:#ffb86c,stroke:#ffb86c,color:#282a36
    classDef fix fill:#50fa7b,stroke:#50fa7b,color:#282a36
    class S start
    class Q1,Q2,Q3 check
    class M,P,SCH,OFF,F fix
```

如上图所示，CPU 性能问题要先分成「CPU 真的在算」「CPU 在等内存」「CPU 在等调度」和「CPU 根本不在等」四种情况，前两种用 `perf stat` 与 `perf record` 往下钻，第三种切到调度与限流，第四种则要承认瓶颈可能不在 CPU 上。

## 运行队列、调度延迟与 Java 线程：perf 看不到的那一半

我们已经反复强调，perf 采样只发生在 CPU 上执行的那一刻，所以它能回答「CPU 时间花在哪些函数上」，却回答不了「线程为什么没有拿到 CPU」以及「线程拿到 CPU 之前等了多久」。

这两个问题的答案藏在运行队列与调度器里：一个线程被唤醒后并不会立刻运行，它要先进入某个 CPU 的运行队列，等待调度器按策略选中它，这段时间就是调度延迟，它会原封不动地叠加到请求延迟上。

从宏观指标看，`vmstat 1` 的 `r` 列表示正在运行和等待运行的进程数，如果它持续大于 CPU 核数，说明有人在排队；`uptime` 里的 load average 把可运行进程与不可中断睡眠进程一起算进去，所以 load 高不一定代表 CPU 忙，也可能是大量线程堵在磁盘 IO 上。

更精细的饱和度指标是 PSI（Pressure Stall Information），Linux 4.20 之后 `/proc/pressure/cpu` 会给出 `some` 与 `full` 两种口径下等待 CPU 的时间占比，它比 load average 更接近「线程因为拿不到 CPU 被耽误了多久」这个问题，相关原理在 [[Linux/性能工程/02 性能观测体系——Counters、Tracing、Profiling 与 proc、ftrace、strace|性能观测体系]] 里已经讲过。

这些指标回答的是「有没有人在排队」，而上下文切换与跨核迁移回答的是「排队和搬运有多频繁」，两者结合起来才能判断调度开销是正常轮转还是已经变成了性能问题。

```bash
$ perf stat -e context-switches,cpu-migrations,task-clock -p 18422 -- sleep 10
$ pidstat -w -p 18422 1 5
```

`context-switches` 是进程或线程被换下、换上的总次数，`cpu-migrations` 是线程被迁移到另一个 CPU 的次数，频繁迁移会让线程在新的核上重新建立缓存工作集，典型的症状是 `cycles` 不低、`instructions` 不多、IPC 却持续偏低。

要把调度延迟落到具体线程，`perf sched` 是最直接的工具，它记录 `sched_wakeup`、`sched_switch`、`sched_migrate_task` 等调度事件，再以线程为单位统计每次唤醒到真正运行之间的等待时间。

```bash
$ perf sched record -- sleep 5
$ perf sched latency
$ perf sched map
$ perf sched timehist
```

`perf sched latency` 会按线程列出运行总时长、切换次数、平均延迟与最大延迟，如果某个业务线程的最大调度延迟达到几十毫秒，而系统核数并不紧张，就要怀疑抢占、CPU 限流或中断风暴；`perf sched map` 可以看线程在 CPU 之间的迁移情况，频繁跨核迁移会让缓存局部性变差；`perf sched timehist` 则把每次唤醒的延迟按时间线排开，便于和业务日志对齐。

**调度延迟是线程醒了但还没拿到 CPU 的那段时间，它会原封不动地加进请求延迟。**

调度延迟的根因可以从调度器模型来理解：每个 CPU 有自己的运行队列，普通线程由 CFS 或从 6.6 内核开始默认使用的 EEVDF 调度器管理，调度器根据权重、虚拟运行时间与虚拟截止时间在队列里挑选下一个执行者，调度类的优先级从高到低依次是 stop、deadline、实时与普通公平调度，任何高优先级任务都可能抢占普通线程。

对于普通线程，nice 值映射成调度权重，权重差异体现在 CPU 时间的分配比例上，而不是绝对的优先级；当就绪线程数超过一个核在一个调度周期内能轮转的数量时，每个线程分到的时间片被压缩，上下文切换次数上升，调度延迟的长尾也随之出现，调度器演进细节可以回看 [[Linux/进程与调度/08 调度器演进——从 O(n)、O(1) 到 CFS 与 EEVDF|调度器演进]] 与 [[Linux/进程与调度/09 实时调度与调度策略全景——SCHED_FIFO、SCHED_RR 与 SCHED_DEADLINE|实时调度与调度策略全景]]。

在 CFS 里，每个可运行线程维护一个 `vruntime`，调度器每次挑 `vruntime` 最小的线程，nice 值通过权重改变 `vruntime` 的增长速度；EEVDF 在这个基础上引入了虚拟截止时间与资格判断，让公平性与延迟约束能够更直接地表达出来，但「按权重分享 CPU」与「按时间片轮转」这两个直观模型对性能分析仍然有帮助。

调度周期与最小粒度这类参数决定了一个线程一次至少能跑多久、多久以后会被抢占，它们的默认值会随内核版本与 CPU 数量变化；在 CFS 时代常见的是 `sched_latency_ns` 与 `sched_min_granularity_ns`，EEVDF 则使用基础时间片与虚拟截止时间，调参前应当先用本机的 `sysctl` 与内核文档确认参数名称，不要照搬旧文章里的默认值。

上下文切换的成本不只是保存与恢复寄存器，更贵的是缓存与 TLB 的工作集被切换掉：线程重新上 CPU 后，它原来热在 L1、L2 里的数据可能要重新从 L3 或内存加载，于是切换越频繁，每个线程实际能利用的缓存窗口越短。

因此「上下文切换次数高」本身不是结论，要结合切换是谁引起的：等锁、等 IO、等网络会让线程主动睡眠再唤醒，这属于阻塞型切换；时间片耗尽或被更高优先级任务抢占属于抢占型切换；如果切换次数高但每次切换后线程只运行极短时间，调度开销就会明显挤占有效计算。

容器环境里还要额外关注 cgroup 的 CPU 带宽限制，它和 nice 权重不是一回事：`cpu.max` 或 v1 的 `cpu.cfs_quota_us` 规定每个周期内最多能消耗多少 CPU 时间，周期默认是一百毫秒，配额用完以后这个 cgroup 里的所有可运行线程都会被节流，一直等到下一个周期才恢复。

这种「配额用尽就整体冻结」的语义会让延迟呈现与周期同频的锯齿：应用在周期前半段用光配额，后半段线程全部停摆，下一个周期开始时积压线程一起醒来，于是 P99 每隔一段时间就出现一次尖刺。

**CPU 配额限制的是周期内的总时间片，不是瞬时速率，所以限流会制造周期性尖刺。**

```bash
$ cat /sys/fs/cgroup/cpu.max
$ cat /sys/fs/cgroup/cpu.stat
$ cat /sys/fs/cgroup/cpu.pressure
```

在 cgroup v2 里，`cpu.max` 的两列分别是配额与周期，`cpu.stat` 里的 `nr_periods`、`nr_throttled`、`throttled_usec` 能直接说明容器被限流的频率与总时长，较新的内核还提供 `cpu.max.burst` 让未用完的配额在短时间里累积使用，但突发能力不是免费的，突发结束后依然会面对更长的队列。

需要把权重与配额分开看：cgroup v1 的 `cpu.shares` 与 v2 的 `cpu.weight` 只在 CPU 争用时决定相对份额，空闲核不会被「存起来」；`cpu.max` 则是硬上限，即使整机有空闲核，容器用超配额也会被冻结到下一个周期。

一个常见的配置误区是把配额设成非整数核，比如用一百五十毫秒配额配一百毫秒周期，看起来给了 1.5 核，实际在每个周期末尾都会出现一段所有线程一起停摆的窗口；对延迟敏感的服务，应当把配额与业务线程数、GC 峰值一起算，并观察 `throttled_usec` 是否与延迟尖刺在时间上重合。

中断与软中断是另一类隐形的 CPU 租户，网卡收包、块设备完成与定时器回调会在软中断上下文里消耗 CPU，`mpstat -P ALL 1` 的 `%soft` 列能看出哪些核被打扰，`/proc/interrupts` 能看出硬件中断落在哪些核上；如果业务线程与高频中断挤在同一个物理核上，即使整机有空闲核，延迟也会明显恶化，这部分与 CPU 隔离、绑核和 cgroup 的完整配合会放到 [[Linux/性能工程/06 CPU 调度延迟与隔离——实时性、亲和性与 cgroup CPU|CPU 调度延迟与隔离]] 里展开。

CPU 亲和性与超线程拓扑会把这个问题放大：把计算线程绑到同一个物理核的两个超线程上，两个线程会争抢执行单元与 L1、L2 缓存，看似用了两个逻辑 CPU，实际吞吐提升有限；`lscpu -p=CPU,CORE,SOCKET` 能看到逻辑 CPU 与物理核的对应关系，绑核之前先确认拓扑比直接写核号更重要。

实时调度类与内核线程同样会影响延迟，实时任务可以抢占普通线程，某些驱动或中断线程的优先级也高于业务线程；排查时可以看 `ps -eLo pid,cls,rtprio,ni,comm` 或 `chrt -p <pid>`，确认是否有实时任务与业务线程共享同一批核，再决定是隔离这些核还是调整业务布局。

最后，Java 应用在这套 CPU 图景里有一个非常具体的映射问题：HotSpot 的平台线程与操作系统线程是一比一映射的，每个 `java.lang.Thread` 对应一个内核可见的 pthread，真正的调度由操作系统完成，JVM 不负责用户态时间片分配。

这意味着 Java 线程的 CPU 利用率、上下文切换与调度延迟在操作系统层完全可见，但 Java 层面的线程状态与操作系统状态并不等价：Java 的 `RUNNABLE` 既包含正在 CPU 上运行的线程，也包含已经就绪、正在运行队列里等调度的线程，所以看到大量 `RUNNABLE` 并不代表它们都在干活。

**Java 的 `RUNNABLE` 不等于正在运行，它只是表示线程具备运行条件。**

把两层对齐的常用办法是用 `top -H -p <pid>` 观察操作系统线程的 CPU，再用 `jcmd <pid> Thread.print` 或 `jstack` 找到对应的 Java 线程，`jstack` 输出里的 `nid` 是十六进制操作系统线程号，与 `top -H` 或 `ps -L` 显示的数字可以互相换算。

```bash
$ top -H -p 18422
$ jcmd 18422 Thread.print | grep -A3 'http-nio'
$ asprof -e cpu -d 30 -f /tmp/java.html 18422
```

如果只看 Java 栈，async-profiler 给出的火焰图通常比 perf 更直接；如果热点落在 JNI、动态库或内核路径，就需要用 perf 采 native 栈并配合 `/tmp/perf-<pid>.map` 解析 JIT 符号，两者不是替代关系，而是分别从 Java 世界与机器世界看同一个进程。

把 Java 线程状态、操作系统状态与 `perf` 的可见范围画在一张图上，许多「线程明明在忙却查不到」的困惑就能解释了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    J["Java 平台线程 RUNNABLE"] --> RQ["OS 运行队列 R"]
    RQ --> CPU["CPU 执行中：perf 采样可见"]
    J --> BL["Java BLOCKED / WAITING / TIMED_WAITING"]
    BL --> OFF["OS 睡眠 S：off-CPU 可见"]
    CPU -->|"阻塞或时间片耗尽"| RQ
    V["Java 虚拟线程"] --> C["载体线程（平台线程）"]
    C --> RQ
    CPU -.-> JFR["JFR 与 JVM 内部事件"]
    OFF -.-> JFR

    classDef java fill:#ffb86c,stroke:#ff79c6,color:#282a36
    classDef os fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef obs fill:#50fa7b,stroke:#50fa7b,color:#282a36
    class J,BL,V java
    class RQ,CPU,OFF,C os
    class JFR obs
```

如上图所示，`perf` 的采样只落在「CPU 执行中」这个框里，线程在运行队列里等待属于调度延迟，线程在 Java 层等待锁或条件变量属于 off-CPU 时间，而虚拟线程还要再隔着载体线程这一层。

GC 线程与虚拟线程是另外两个容易误读的维度：GC 工作线程会消耗真实的 CPU，而 Stop-The-World 暂停期间业务线程被挂起，CPU 利用率下降、运行队列看起来正常，但请求延迟会突然跳高，用 JFR 的 `jdk.GarbageCollection` 事件与 GC 日志才能把这段停顿和业务延迟对齐。

Java 21 引入的虚拟线程则改变了线程与载体线程的对应关系，大量虚拟线程复用在少量平台载体线程上，操作系统层的运行队列与 `perf` 看到的是载体线程而不是业务虚拟线程；排查虚拟线程应用时，既要看载体线程有没有被 pin 住，也要看 JFR 里的虚拟线程事件，JDK 21 中在 `synchronized` 块内阻塞会钉住载体线程，后续版本逐步放宽了这一限制。

GC 的两种影响方式要分开判断：如果 GC 线程本身在 CPU 上跑得很忙，它消耗的是真实 CPU 时间，表现为业务可用算力下降；如果业务线程在 STW 期间被暂停，它们既不运行也不在运行队列里，`perf` 与运行队列指标都可能看起来平静，但请求延迟会出现台阶式跳升。

虚拟线程的 pinning 则是另一种形态：当载体线程被钉住时，原本可以被复用的载体线程不再让出，调度器只能创建更多载体线程或者让其他虚拟线程排队，表现出来的可能是 OS 层载体线程数上升、CPU 看起来被占满，但业务吞吐并没有同步增长；JDK 21 的 `synchronized` 块与部分 native 调用是常见的钉住来源，升级到后续 JDK 或改用 `ReentrantLock` 能缓解这个问题。

容器里的 JVM 还有一层配额感知问题：JVM 会按自己看到的 CPU 数量计算 GC 与 JIT 编译线程数，如果版本过旧或容器配置不当，它可能按宿主机核数创建大量线程，在配额很小的容器里瞬间触发限流；可以用 `java -XshowSettings:system -version` 核对 JVM 实际识别的 CPU 与内存，再结合 `cpu.stat` 判断限流是否与 GC 或编译高峰重合。

如果 JVM 识别到的 CPU 数仍然不符合容器配额，可以显式设置 `-XX:ActiveProcessorCount` 或调整容器资源配置，使 GC 线程数、JIT 编译线程数与实际可用算力匹配；不过这类参数只能修正线程数量，不能让容器突破 `cpu.max`，真正的容量判断仍要回到配额、业务并发与延迟目标上。

## 总结

在今天这篇文章中，我为你详细讲解了 perf 的采样原理、事件模型、`perf record` 与 `perf report` 的工作方式、调用栈展开与符号解析的边界，以及火焰图和差分火焰图的读法。

我们从一个基本事实出发：`perf stat` 读取的是 PMU 与软件事件的累计计数，回答「CPU 的效率如何」，`perf record` 依靠计数器溢出时的中断采样，回答「CPU 时间花在哪些调用链上」，而调用栈能否展开、符号能否解析，决定了这些样本能不能变成可读的结论。

**perf 给出的是一张 on-CPU 的采样地图，它擅长定位计算热点，却不记录线程在运行队列与阻塞点上的等待。**

火焰图把这张地图压缩成宽度正比于样本占比的堆叠矩形，平顶宽矩形是自身耗时，宽而高的矩形只是路径，差分火焰图则把优化前后的两张地图叠在一起，用红蓝变化验证改动是否真的让总成本下降；但这份验证只有在负载、并发、采样参数都受控时才成立。

当 CPU 利用率不高而延迟很高时，答案往往不在火焰图里，而在运行队列、调度延迟、cgroup 限流、中断分布与 Java 线程映射里，只有把 on-CPU 与 off-CPU、计算与等待拼在一起，CPU 性能分析才算完整。

在下一篇文章中，我会顺着火焰图里那些「函数很热、代码很简单、IPC 却很低」的现象继续往下走，带你进入 CPU 微架构层，拆开缓存层级、分支预测、乱序执行与 SIMD 向量化，看看同一条循环为什么会因为数据布局与指令选择而相差数倍。

## 参考资料

1. Brendan Gregg, *Flame Graphs*, 2011: https://www.brendangregg.com/flamegraphs.html
2. Brendan Gregg, *perf Examples*: https://www.brendangregg.com/perf.html
3. Linux Kernel Documentation, *perf_events*: https://www.kernel.org/doc/html/latest/perf/
4. Linux man-pages, *perf_event_open(2)*、*perf-stat(1)*、*perf-record(1)*、*perf-report(1)*: https://www.kernel.org/doc/man-pages/
5. Brendan Gregg, *Systems Performance*, 2nd Edition, Chapter 6 "CPUs", Pearson, 2020.
6. Ingo Molnar, *perf: core tools infrastructure*, Linux kernel mailing list, 2009.
7. async-profiler documentation: https://github.com/async-profiler/async-profiler
8. OpenJDK, *JEP 444: Virtual Threads*, 2023: https://openjdk.org/jeps/444
