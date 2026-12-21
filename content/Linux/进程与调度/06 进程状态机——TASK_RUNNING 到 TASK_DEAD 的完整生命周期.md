---
title: "06 进程状态机——TASK_RUNNING 到 TASK_DEAD 的完整生命周期"
date: 2026-12-21
tags: [Linux, 内核, 调度, 故障排查]
keywords: [进程状态, task_struct, TASK_RUNNING, TASK_INTERRUPTIBLE, TASK_UNINTERRUPTIBLE, TASK_KILLABLE, TASK_IDLE, TASK_STOPPED, TASK_TRACED, TASK_DEAD, EXIT_ZOMBIE, 丢失唤醒, D 状态, wchan, load average, schedstat]
aliases: [Linux 进程状态, 进程状态机, D 状态进程, 不可中断睡眠, 丢失唤醒]
---

# 06 进程状态机——TASK_RUNNING 到 TASK_DEAD 的完整生命周期

**摘要：**

在上一篇文章中，我为你详细讲解了进程如何通过 exit、wait 与僵尸进程走完最后一段路，而那条收尾路径里反复出现的一个幕后角色，就是 task_struct 的 __state 字段。你在终端里敲下 ps 时看到的 STAT 列只有一个字母，这个字母背后却是一张按位组合的状态掩码，内核用它决定一个任务能不能被调度、能不能被信号打断、要不要计入负载，以及什么时候该被从运行队列里摘下来。今天这篇文章，我们就沿着一次状态转换的完整路径，先拆开用户可见状态与内核状态全集之间的映射，再走完睡眠、唤醒、抢占、停止、跟踪与退出这几条转换通道，把 set_current_state 的内存屏障、丢失唤醒的窗口、try_to_wake_up 的唤醒流程与 schedule 的二次检查串成一条完整证据链。随后我们会把 D 状态单独拎出来，解释它为什么存在、为什么能拖垮 load average、TASK_KILLABLE 与 TASK_IDLE 各自修补了什么，最后落到 /proc、wchan、stack 与 schedstat 这些观测入口上，给出可以复核的排查顺序。

## 一个字母背后的位掩码：用户可见状态与内核状态全集

在上一篇文章中，我为你详细讲解了 [[Linux/进程与调度/05 进程的终结与善后——exit、wait 与僵尸进程|exit、wait 与僵尸进程]] 的完整流程，也看到 task_struct 的状态在退出前后怎样变化，不过那只是状态机的一条边。今天我们把视角拉开了，从最熟悉的 ps 输出出发，看看内核究竟用多少种状态描述一个任务，以及这些状态之间是怎样互相转换的。

先看一张最常见的状态快照，命令 ps -eo pid,stat,wchan:24,comm 把每个任务压缩成一个字母加若干修饰符，看起来像是一个简单的枚举，其实它是一份经过过滤的摘要。

```bash
$ ps -eo pid,stat,wchan:24,comm | head -n 7
  PID STAT WCHAN                    COMMAND
    1 Ss   do_epoll_wait            systemd
  812 Sl   -                        nginx
 2043 R    -                        python3
 3188 D    rpc_wait_bit_killable   nfs_client
 4210 I    worker_thread           kworker/0:1
 9001 T    do_sigtimedwait          sleeper
 9042 Z    -                        defunct
```

这段输出里第一列的字母是进程状态，后面的 l、s、+、<、N、L 是 ps 从其它字段拼出来的修饰符，比如 l 表示多线程、s 表示会话首进程、+ 表示在前台进程组，而 l 与数字 1 在等宽字体下很容易看错，要确认线程数可以直接看 /proc/<pid>/task 目录的条目数。第二列的 wchan 是任务阻塞时停留的内核函数名，运行中的任务通常显示短横线，像 3188 这一行已经提前把 NFS 等待的线索交给了你。

很多人会把这一列当成内核状态的枚举值，实际上第一个字母来自 /proc/<pid>/stat 的第三个字段，而 /proc/<pid>/status 里的 State 行给出的是同一个映射的字符串版本，两处都出自内核 fs/proc/array.c 里的 task_state_array 数组。

```c
/* fs/proc/array.c，Linux 6.6，节选 */
static const char * const task_state_array[] = {
    "R (running)",   "S (sleeping)", "D (disk sleep)",
    "T (stopped)",   "t (tracing stop)", "X (dead)",
    "Z (zombie)",    "P (parked)",   "I (idle)",
};
```

数组的下标并不是状态位的原值，而是 task_state_index() 把位掩码折算之后得到的索引，所以 0x01 对应 S、0x02 对应 D、0x04 对应 T，看起来像是下标恰好等于最高置位的位置，实际上是 fls() 取最高位序号的结果。理解这一层折算，比背下九个字符串要重要得多，因为它解释了为什么组合状态会被压缩成一个字母，也解释了为什么某些内核状态在用户态根本看不到。

那么，内核为什么要把状态做成位掩码，而不是做成一个普通枚举呢？因为 task_struct 的 __state 需要同时表达「我在等什么」与「这件事能不能被打断」，多个位可以同时置起，内核想描述的是睡眠原因的组合，而不是让任务停在一个封闭的格子里。

把 6.x 内核 include/linux/sched.h 里的定义摊开，主要状态位与用户可见字母的对应关系如下表所示。

| 常量 | 值 | 可见字母 | 含义 |
| :--- | :--- | :--- | :--- |
| `TASK_RUNNING` | 0x0000 | `R` | 未置起任何睡眠位 |
| `TASK_INTERRUPTIBLE` | 0x0001 | `S` | 可被信号唤醒的睡眠 |
| `TASK_UNINTERRUPTIBLE` | 0x0002 | `D` | 不响应普通信号的等待 |
| `__TASK_STOPPED` | 0x0004 | `T` | 作业控制导致的停止 |
| `__TASK_TRACED` | 0x0008 | `t` | ptrace 跟踪导致的暂停 |
| `EXIT_DEAD` | 0x0010 | `X` | 正在被回收的退出态 |
| `EXIT_ZOMBIE` | 0x0020 | `Z` | 已退出、等待父进程 wait |
| `TASK_PARKED` | 0x0040 | `P` | 内核线程被 park |
| `TASK_DEAD` | 0x0080 | 不直接显示 | 调度器最后切换前的状态 |
| `TASK_WAKEKILL` | 0x0100 | 修饰位 | 允许 SIGKILL 唤醒 |
| `TASK_WAKING` | 0x0200 | 修饰位 | 正在被唤醒的瞬态 |
| `TASK_NOLOAD` | 0x0400 | 修饰位 | 不计入负载统计 |
| `TASK_NEW` | 0x0800 | 修饰位 | 刚创建、尚未入队 |
| `TASK_KILLABLE` | 0x0102 | `D` | 不可中断睡眠加 WAKEKILL |
| `TASK_IDLE` | 0x0402 | `I` | 不可中断睡眠加 NOLOAD |

这张表里最容易被误读的是 TASK_KILLABLE 这一行。你在一些文章里会看到「较新内核把可杀的 D 状态显示为 K」的说法，但只要翻到 task_state_array 就会发现数组里没有 K 这一项，内核也从未给 TASK_KILLABLE 分配独立的可见字母。

task_state_index() 会先做一次 (tsk_state | exit_state) & TASK_REPORT，再用 fls() 求出最高置位的下标；TASK_KILLABLE 里的 TASK_WAKEKILL 位不在 TASK_REPORT 掩码中，被过滤掉之后只剩 TASK_UNINTERRUPTIBLE，所以在 /proc 与 ps 里它依然显示为 D。换句话说，你无法只凭状态字母区分一个 D 状态进程能不能被 kill -9 杀掉。

TASK_IDLE 走的是另一条特殊路径，内核在 __task_state_index() 里显式判断 (tsk_state & TASK_IDLE) == TASK_IDLE，把这个组合映射到 TASK_REPORT 之外的 TASK_REPORT_IDLE，于是它在用户态显示为 I。到了 6.x 内核，PREEMPT_RT 使用的 TASK_RTLOCK_WAIT 也会被折叠成 D，而 TASK_FREEZABLE、TASK_FROZEN 这些与冻结相关的新位同样不会单独暴露给用户态。

需要明确的是，用户态看到的永远是一份投影而不是原始位图，ps 的状态字母回答的是「这个任务大致在做什么」，它既不能告诉你完整的睡眠掩码，也不能告诉你唤醒它需要哪些条件。排查时如果你只盯着字母，就会漏掉掩码里真正决定行为的那几个修饰位。

举个实际例子，当你在生产机器上看到一片 D 状态的 NFS 进程时，kill -9 能不能生效并不取决于字母 D，而取决于内核在那条等待路径上写的是 TASK_UNINTERRUPTIBLE 还是 TASK_KILLABLE，这一点在后面的 D 状态章节里会展开。眼下你只需要记住，字母是入口，掩码才是事实。

除了 __state 之外，task_struct 还有一个独立的 exit_state 字段，内核注释里专门解释了为什么要把它拆成两套位。__state 描述的是任务的可运行性，exit_state 描述的是任务的退出进度，两者分开之后，唤醒路径修改 __state 时就不会误改退出状态，退出路径设置 exit_state 时也不会把任务重新变成可运行。**内核用 __state 与 exit_state 两套字段分别记录运行态与退出态，这样修改一套就不会误改另一套。**

解析 /proc 文件时还有两个容易被忽略的细节，一个是进程名 comm 可能包含空格与括号，另一个是 /proc/<tgid> 目录下只有一个 task 目录代表组内的主线程。下面这条命令用 sed 去掉最后一个右括号之前的内容，可以避开 comm 错位的问题。

```bash
$ sed 's/.*) //' /proc/12345/stat | awk '{print $1}'
D
$ grep -E '^(State|Tgid|Threads):' /proc/12345/status
State:	D (disk sleep)
Tgid:	12345
Threads:	4
```

前面的 sed 剥离动作让字段偏移变得稳定，awk 取到的第一个字段就是状态字母；status 里的 State 是当前这个 task 的状态，Tgid 是线程组编号，Threads 是这个线程组里的执行流数量。多线程进程的主线程与工作线程状态可能完全不同，要看到每个线程的情况，需要进到 /proc/<tgid>/task/<tid>/ 目录里逐个读取。

再回到 TASK_RUNNING 的取值是 0 这件事，这个数字本身就说明了它的语义，它表示「没有置起任何睡眠位」，而不是「此刻正占着一颗 CPU」。一个处于 TASK_RUNNING 的任务可能正在某个 CPU 上执行，也可能已经挂在运行队列上排队等待，这两种情况在内核里通过 on_cpu 与 on_rq 区分，在 ps 里却都显示为 R。

这个区分会直接影响你对 CPU 竞争的判断，一台 8 核机器上出现 20 个 R 状态进程，可能意味着 12 个任务正在排队，也可能意味着任务切换得非常快，每个任务只占用很短的时间片。要衡量真实的竞争程度，应该看运行队列长度、上下文切换次数与调度等待时间，而不是数 ps 里有多少个 R。

如果你把内核里的状态转换画成一张图，会发现这些位并不是彼此孤立的格子，而是一个以 TASK_RUNNING 为中心、向多种睡眠与停止状态分叉又汇合回来的有向图。新建任务从 TASK_NEW 出发，经过 wake_up_new_task() 进入运行队列，随后在等待资源、被信号停止、被调试器跟踪或者调用 do_exit() 时走向不同的出口。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    NEW["TASK_NEW 刚创建"] -->|"wake_up_new_task"| R["TASK_RUNNING 可运行"]
    R -->|"等待条件不满足"| S["TASK_INTERRUPTIBLE 可中断睡眠"]
    R -->|"等待不可中断资源"| D["TASK_UNINTERRUPTIBLE 不可中断睡眠"]
    R -->|"可杀等待"| K["TASK_KILLABLE 可杀睡眠"]
    R -->|"内核线程空闲"| I["TASK_IDLE 不计负载空闲"]
    S -->|"条件满足或信号"| R
    D -->|"条件满足"| R
    K -->|"条件满足或 SIGKILL"| R
    I -->|"条件满足"| R
    R -->|"SIGSTOP 等"| T["TASK_STOPPED 作业控制停止"]
    T -->|"SIGCONT"| R
    R -->|"ptrace 暂停"| TR["TASK_TRACED 被跟踪暂停"]
    TR -->|"调试器恢复"| R
    R -->|"do_exit"| Z["EXIT_ZOMBIE 等待收尸"]
    Z -->|"父进程 wait"| X["EXIT_DEAD 被回收"]
```

如上图所示，整张图里出口最少的状态是 TASK_UNINTERRUPTIBLE，它只有「条件满足」这一条出路，而 TASK_KILLABLE 多了一条 SIGKILL 的边，TASK_INTERRUPTIBLE 则多了一条信号唤醒的边。状态机的出口数量决定了它有多危险，这也是后面我们反复强调 TASK_KILLABLE 的意义所在。

理解了用户可见状态与内核位掩码的映射，我们再看状态机怎么转。状态位定义了我们能看到什么，真正让状态机动起来的却是睡眠、唤醒、抢占与退出这几条路径，接下来我们就从一次最简单的等待开始。

## 睡眠与唤醒：状态转换里最容易出错的几步

进程进入睡眠的代码看起来总是长得差不多，几乎都遵循同一个三步模板，先把当前任务标记成某个睡眠态，再检查等待条件，条件不满足就调用 schedule() 让出 CPU，醒来之后重新检查条件。

```c
for (;;) {
    set_current_state(TASK_INTERRUPTIBLE);
    if (condition)
        break;
    schedule();
}
__set_current_state(TASK_RUNNING);
```

这段模板里的三行各有分工，set_current_state() 把 current->__state 写成 TASK_INTERRUPTIBLE 并带上一个内存屏障，if 检查等待条件是否已经满足，schedule() 在条件不满足时把 CPU 让给其它任务，醒来之后循环回到开头继续检查。**先设状态、再查条件、最后让出，这三步的顺序本身就是睡眠正确性的一部分。** 如果把它们颠倒过来，一个极其隐蔽的丢失唤醒窗口就会打开。

假设有人把代码写成先检查条件、再设置状态，那么在这两步之间就存在一个空档：检查的那一刻条件还不成立，另一个 CPU 上的唤醒者把条件改成成立并调用 wake_up_process()，此时睡眠者的状态还是 TASK_RUNNING，唤醒者看到状态不匹配便直接返回，随后睡眠者把自己设成 TASK_INTERRUPTIBLE 并调用 schedule()，从此再也没有人来叫醒它。

这类问题在并发编程里被称为丢失唤醒（Lost Wakeup），它的可怕之处在于窗口极窄、复现极难、现象却是永久挂死。内核为了避免它，在 set_current_state() 里使用了 smp_store_mb()，而 try_to_wake_up() 在读取目标状态之前也执行了一个完整内存屏障，两边配对之后，内存模型保证唤醒者要么看到睡眠状态并把任务标记回 TASK_RUNNING，要么睡眠者在屏障之后能看到条件已经被改写。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant S as 睡眠者
    participant W as 唤醒者
    S->>S: set_current_state 置 TASK_INTERRUPTIBLE 并带屏障
    W->>W: 把 condition 改为成立
    W->>S: try_to_wake_up 读到睡眠位并将状态置回 TASK_RUNNING
    S->>S: 再次检查 condition 已成立，break 不再 schedule
    Note over S,W: 若先查条件再设状态，唤醒会落在状态仍为 RUNNING 的窗口里而丢失
```

如上图所示，正确的顺序让唤醒与睡眠之间有了明确的先后关系，读写屏障负责把两个 CPU 上的动作串成一条可判定的时间线。你可以把状态字看成一把门闩，睡眠者先在门上挂出「请叫醒我」的牌子，再回头确认事情有没有办完，唤醒者只有在看到牌子时才会去敲门。

不过，光有内存屏障还不够，内核里真正被广泛使用的睡眠接口是等待队列，它把「挂到队列上、设置状态、检查条件、摘下来」这一串动作封装成了几个标准函数。

```c
DEFINE_WAIT(wait);
for (;;) {
    prepare_to_wait(&wq, &wait, TASK_INTERRUPTIBLE);
    if (condition || signal_pending(current))
        break;
    schedule();
}
finish_wait(&wq, &wait);
```

prepare_to_wait() 把当前任务挂到等待队列 wq 上并设置 TASK_INTERRUPTIBLE，finish_wait() 在醒来后把任务从队列里摘掉，中间的循环负责处理两类意外：条件被别的线程满足了，或者有信号正在等待处理。等待队列的价值在于让唤醒者知道该叫醒谁，wake_up() 会遍历队列上的等待项，而不是盲目地遍历整个进程表。

这里有一个必须用 while 而不是 if 的理由，等待队列的语义允许虚假唤醒（Spurious Wakeup），也就是进程在条件并没有满足的情况下被叫醒。成因可能是信号打断、独占唤醒的竞争或者超时，所以醒来之后必须重新检查条件，用户态的 pthread_cond_wait() 内部同样是一个循环，这就是条件变量必须配 while 检查的根本原因。

内核还为等待队列提供了独占唤醒，等待项可以带上 WQ_FLAG_EXCLUSIVE 标志，唤醒者只挑一个独占等待者，避免一次事件把整条队列上的任务全部叫醒。这个机制在 epoll 的 EPOLLEXCLUSIVE 与网络协议栈的 accept 路径上都有应用，高并发下多个工作进程同时等待同一个监听套接字时，惊群效应会白白消耗大量调度与上下文切换开销。

睡眠的另一半是唤醒，唤醒路径的核心函数是 try_to_wake_up()，它的任务是把一个正处于睡眠态的任务重新放回运行队列，并在合适的时候触发抢占。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["wake_up_process 调用 try_to_wake_up"] --> B["在 pi_lock 保护下检查 task 的 __state 是否匹配掩码"]
    B -->|"不匹配：已在运行或不可被唤醒"| Z["直接返回"]
    B -->|"匹配"| C["置 TASK_WAKING 并获取目标运行队列锁"]
    C --> D["select_task_rq 选择目标 CPU：唤醒亲和性与上次运行的 CPU"]
    D --> E["ttwu_queue 入队：本地直接入队，远端发 IPI 通知"]
    E --> F["把状态置为 TASK_RUNNING，enqueue_task 挂入运行队列"]
    F --> G{"check_preempt_curr 判断新任务是否应抢占当前任务"}
    G -->|"是"| H["resched_curr 置起 TIF_NEED_RESCHED"]
    G -->|"否"| I["留在运行队列等待调度"]
```

这张图里最值得琢磨的是 TASK_WAKING 这个瞬态位，它存在的意义是防止两个 CPU 同时把同一个任务塞进各自的运行队列。唤醒者要先用 cmpxchg 把目标状态改成 TASK_WAKING，只有成功的人才有资格继续入队，其它并发的唤醒者看到这个位就知道有人正在处理，于是直接退让，等任务真正挂上队列之后状态才会落回 TASK_RUNNING。

select_task_rq() 的选择也不是随意的，它会把唤醒者所在的 CPU、目标上次运行的 CPU 以及缓存的冷热情况一起纳入判断，尽量让刚被唤醒的任务在它热数据所在的 CPU 上运行，从而减少跨核的缓存失效。唤醒一个任务并不意味着它立刻会执行，如果目标 CPU 正在运行更高优先级的任务，被唤醒者仍然要在运行队列上继续等待，只是它的状态已经从睡眠位变成了可被调度的 TASK_RUNNING。

**唤醒一个任务只是把它放回运行队列，并不意味着它会立刻获得 CPU。** 真正决定谁先运行的，是目标 CPU 上当前任务与所有可运行任务的优先级、调度策略与运行队列顺序，唤醒路径只负责把「可以运行」这个信号送进调度器。

ttwu_queue 还要区分本地与远端两种情况，唤醒者与被唤醒者恰好共享同一颗 CPU 时，入队可以在本地完成；目标任务原本在另一颗 CPU 上时，唤醒者要么把任务挂到那条远程队列并发送 IPI 让目标 CPU 的调度器重新评估，要么把任务拉到自己所在的 CPU 上以减少一次核间迁移。远程唤醒的 IPI 与调度器重新评估构成了唤醒延迟的一部分，这也是为什么高并发服务会关心 CPU 亲和性与 wake_affine 的行为。

信号唤醒走的是另一套入口，signal_wake_up_state() 会把信号类型转换成对应的唤醒掩码再调用 wake_up_state()。普通信号只会匹配 TASK_INTERRUPTIBLE，所以处于 TASK_UNINTERRUPTIBLE 的任务对信号毫无反应；TASK_KILLABLE 带有 TASK_WAKEKILL 位，致命信号可以通过这个位把它从睡眠中拉出来，这也是后面 D 状态章节里「有些 D 能杀、有些 D 不能杀」的内核依据。

对于处于 TASK_INTERRUPTIBLE 的任务，被信号唤醒之后系统调用通常不会直接返回成功，而是返回一个内核内部的错误码 -ERESTARTSYS。这个错误码不会原样出现在用户态，内核在返回用户空间之前会先运行信号处理函数，再根据系统调用是否被标记为可重启来决定是自动重试还是让用户态看到 EINTR。

内核判断「该不该为信号醒来」时用的是 signal_pending_state()，它先看有没有待处理信号，再看当前睡眠状态是否允许被这个信号打断。TASK_INTERRUPTIBLE 对普通信号与致命信号都开放，TASK_KILLABLE 只对带 WAKEKILL 的致命信号开放，TASK_UNINTERRUPTIBLE 什么都不接受；同一个信号发出之后要不要唤醒任务，取决于目标此刻处在哪种状态。

这个重启决策由信号处理函数安装时是否设置 SA_RESTART 决定，设置了 SA_RESTART 的处理函数会让可重启的系统调用在用户态毫无感知地重来一遍，没有设置的处理函数则会让系统调用返回 EINTR。wait 家族与 epoll_wait 等调用并不总是受 SA_RESTART 保护，所以任何可能阻塞的系统调用都应该显式检查 EINTR，把它当成错误码交给上层吞掉是生产环境里常见的偶发故障来源。

醒来之后还有一道容易被忽略的防线，__schedule() 在真正切换任务之前会重新读取一次 prev->__state。如果任务在设置状态与调用 schedule() 之间已经被别人唤醒并把状态改回了 TASK_RUNNING，调度器就会发现它仍然可运行，于是不会把它从运行队列里摘掉，也就不会发生一次「睡了却没人叫」的切换。

这道检查与前面的内存屏障配合，构成了丢失唤醒问题的双重保险，也解释了为什么内核里的等待代码看起来总是那么啰嗦：每一行状态设置、每一次条件重查、每一个屏障，都是在填一个具体的并发窗口。需要明确的是，屏障并不能替代锁，它只保证顺序，条件本身是否被正确保护仍然取决于调用者用的是锁、原子变量还是等待队列提供的协议。

**丢失唤醒的防线有两道：内存屏障保证状态写入与条件检查的顺序，调度器在真正切换前再重读一次状态。** 两道防线任何一道缺席，都可能让一个任务在条件已经满足的情况下仍然睡下去，而这种缺陷在没有压力测试的环境里往往几年都不会暴露。

新创建的任务走的是另一条入队路径，copy_process() 把新任务的 __state 设成 TASK_NEW，此时它还没有挂到任何运行队列上，也不会被调度器选中。v6.x 内核的 TASK_NEW 在 sched.h 里占 0x0800 位，它存在的意义是防止一个尚在初始化中的任务被提前调度，等 fork 的最后阶段调用 wake_up_new_task() 时，内核才把它改成 TASK_RUNNING 并入队。

```c
/* kernel/sched/core.c，简化示意 */
void wake_up_new_task(struct task_struct *p)
{
    struct rq_flags rf;
    struct rq *rq = task_rq_lock(p, &rf);
    p->__state = TASK_RUNNING;
    activate_task(rq, p, ENQUEUE_NOCLOCK);
    check_preempt_curr(rq, p, WF_FORK);
    task_rq_unlock(rq, p, &rf);
}
```

这段代码把新任务的状态从 TASK_NEW 改成 TASK_RUNNING，挂进运行队列，再根据父进程与当前 CPU 的情况决定要不要立刻抢占。check_preempt_curr() 里的 WF_FORK 参数告诉调度器这是一个刚 fork 出来的任务，调度器可以据此做一点偏向子进程的启发式判断，但最终要不要切换仍然由运行队列上的优先级与策略决定。

内核线程还有自己的停放状态 TASK_PARKED，kthread_park() 会把一个内核线程停在指定的位置，等 kthread_unpark() 再把它恢复。停放与停止的区别在于它服务的是内核线程的生命周期管理，例如 CPU 热插拔与某些驱动的暂停恢复流程，用户态很少直接看到这个状态，ps 里对应的是 P。

```c
/* 内核线程自身在需要停放时调用，简化示意 */
set_special_state(TASK_PARKED);
schedule();
```

上面两行展示了停放的实质，内核线程用 set_special_state() 把自己置成 TASK_PARKED，再调用 schedule() 让出 CPU，直到 kthread_unpark() 把它唤醒。停放状态与 TASK_UNINTERRUPTIBLE 的区别在于它使用特殊状态写入路径，不参与负载统计也不响应普通信号，只有对应的 unpark 流程才能把它放出来。

带超时的睡眠在内核里也很常见，schedule_timeout() 会在当前任务上挂一个定时器，时间到了就把任务唤醒，schedule_timeout_interruptible() 与 schedule_timeout_killable() 则分别使用可中断与可被杀的状态。msleep() 基于 jiffies 计时，它只能保证至少睡够指定的毫秒数，实际唤醒时间取决于时钟滴答与调度时机，usleep_range() 接受一个时间范围，允许内核在窗口内合并定时器以减少无谓的唤醒。

这些接口背后还有一层边界需要交代，从较新的内核开始，等待队列的宏在 CONFIG_FREEZER 打开时会给状态叠加 TASK_FREEZABLE，让系统挂起与休眠流程能够安全地把等待中的任务冻结起来。你在读 5.x 与 6.x 源码时会看到状态位里多出 TASK_FREEZABLE 与 TASK_FROZEN，它们属于冻结子系统而不是调度器的睡眠分类，用户态同样看不到独立的字母。

睡眠与唤醒解决了任务如何主动让出与如何被叫回来的问题，但一个任务不会永远只靠主动让出来放弃 CPU，内核还必须能在它埋头执行的时候把 CPU 收走。接下来我们就看抢占发生的时机，以及停止、跟踪与退出这几条状态出口。

## 抢占、停止与退出：谁把 CPU 从 TASK_RUNNING 手里拿走

一个 TASK_RUNNING 的任务不会因为自己不想让出就永远占着 CPU，内核在几条固定的路径上检查 TIF_NEED_RESCHED 标志，一旦发现需要重新调度，就在安全的位置调用调度器。最基础的一条路径发生在从系统调用或者中断返回用户态之前，内核会检查这个标志，如果它被置起就先切到另一个任务再回到用户空间。

时钟中断是分时系统能够成立的基础，scheduler_tick() 在每个时钟节拍更新当前任务的运行时间与虚拟运行时，如果时间片耗尽或者发现当前任务已经不再是运行队列里最该运行的那个，就会调用 resched_curr() 把 TIF_NEED_RESCHED 置到当前任务的 thread_info 上。这个标志只是「请求」，真正发生切换要等到内核走到一个允许调度的位置，比如中断返回、系统调用返回或者显式调用 cond_resched()。

唤醒路径也会触发抢占，当 try_to_wake_up() 把一个更高优先级或者更早需要运行的任务挂上运行队列时，check_preempt_curr() 会把它与当前任务比较，如果新任务应该先跑，就会给当前任务置起 TIF_NEED_RESCHED。换句话说，一个正在用户态忙循环的任务，哪怕它从不主动调用 schedule()，也会在时钟中断或者被唤醒的高优先级任务面前让出 CPU。

显式让出是第三条路径，内核代码里大量出现的 cond_resched()、might_resched() 与阻塞点都会检查是否需要重新调度，长循环里插入 cond_resched() 是所有内核开发者的基本功。第四条路径是中断与异常返回，如果中断处理结束时发现有更高优先级的任务在等待，并且内核配置允许抢占，中断返回路径会调用 preempt_schedule_irq() 在返回被中断的任务之前完成一次切换。

```c
/* 抢占请求只是一个标志位，真正切换发生在可调度点 */
if (test_thread_flag(TIF_NEED_RESCHED))
    preempt_schedule_irq();
```

上面这段判断体现了内核抢占的基本模型，设置 TIF_NEED_RESCHED 的动作可以在任何上下文里发生，包括中断处理程序，它只修改一个 thread_info 标志，开销极低；真正的上下文切换被推迟到内核认为安全的位置，那里会检查抢占计数是否为 0、是否持有不能睡眠的锁，然后再决定是否调用 __schedule()。

内核态能不能被抢占，取决于编译时的抢占模型。PREEMPT_NONE 允许内核代码在系统调用里长时间运行而只在返回用户态前检查调度，它追求吞吐量，代价是调度延迟可能达到几十毫秒；PREEMPT_VOLUNTARY 在显式的 cond_resched() 处增加检查，延迟有所改善；PREEMPT 允许内核在大多数位置被抢占，PREEMPT_RT 则把自旋锁替换成可睡眠的互斥锁、把中断处理搬到线程里，把最坏调度延迟压到微秒级，并在 Linux 6.12 正式合入主线。

允许内核抢占之后，内核代码里「这一段不会被打断」的假设不再成立，所以内核必须显式标记出哪些区域禁止抢占。preempt_count 记录当前任务持有的抢占禁止计数，持有自旋锁、屏蔽中断或者处于 RCU 读侧临界区时计数会增加，调度器看到计数不为 0 就不会在当前位置切换任务，这就是为什么内核允许抢占并不意味着可以在任意指令之间切换。

与抢占禁用配套的是 might_sleep() 与 might_resched() 这类调试检查，它们会在调试内核里检查当前上下文是否允许睡眠或者重新调度，一旦发现违反了规则就打印栈回溯。这些检查在正常运行时开销很低，只有在打开 DEBUG_ATOMIC_SLEEP 之类的配置时才会真正报警，它们的存在说明内核把「可抢占性」当成一种需要开发者显式遵守的契约。

从 5.12 引入的 PREEMPT_DYNAMIC 开始，内核可以在启动时通过 preempt=full、preempt=voluntary 或 preempt=none 选择抢占模型，而不用重新编译。这个能力让同一个发行版内核可以兼顾服务器吞吐与桌面响应，但也意味着你在排查延迟问题时必须先确认目标机器的实际抢占模式，不能只看配置文件里的 CONFIG_PREEMPT 取值。

抢占只处理可运行任务之间的切换，内核还提供了两条让任务停在原地的状态路径，一条是作业控制导致的停止，一条是 ptrace 导致的跟踪暂停。TASK_STOPPED 由 SIGSTOP、SIGTSTP、SIGTTIN、SIGTTOU 触发，它的定义是 __TASK_STOPPED 与 TASK_WAKEKILL 的组合，所以即使任务停在停止态，SIGKILL 仍然可以把整个线程组杀掉，SIGCONT 则负责让它恢复运行。

TASK_TRACED 由 ptrace 触发，被调试器、strace 或者 perf 附着的任务会在断点或者系统调用入口停下来，ps 里显示为小写 t，而普通停止显示为大写 T。这两个字母在排查「进程不响应但 CPU 与内存都正常」时非常有用，如果 STAT 是 t，第一件事应该是检查 TracerPid 或者调试工具有没有正常分离，很多时候进程并不是自己卡住了，而是被某个调试器按在了原地。

```bash
$ grep -E '^(State|TracerPid):' /proc/9042/status
State:	t (tracing stop)
TracerPid:	7812
```

status 里的 TracerPid 直接给出了附着者的进程号，7812 就是那个还没有分离的调试器；如果 TracerPid 是 0 而状态仍然是 t，就要考虑调试器异常退出后留下的悬挂跟踪，或者 cgroup 冻结这类复用停顿机制的场景。cgroup v2 的 freezer 通过 JOBCTL_TRAP_FREEZE 让任务在信号处理点停下来，它借用了作业控制与信号机制而不是新增一个调度状态，所以只凭 ps 字母很难区分「被冻结」与「被停止」，需要结合 cgroup.freeze 与 cgroup.events 的值来判断。

停止与跟踪的共同点是它们都需要与唤醒路径串行化，所以内核提供了 set_special_state()，在持有 current->pi_lock 的情况下写入状态，避免正在进行的 TASK_RUNNING 写入与状态修改互相覆盖。普通等待循环可以使用 set_current_state()，但 STOPPED、TRACED、PARKED、DEAD 这些特殊状态必须走 set_special_state()，这是阅读内核等待代码时区分两类状态修改的一个标志。

抢占带来的一个直接后果是，任务并不是只有自己调用 schedule() 才会离开 CPU，内核会在时钟节拍、唤醒路径、系统调用返回与中断返回这些位置替它做决定。**抢占不是任务主动配合的结果，而是内核在安全的调度点强制收回 CPU。** 这也解释了为什么一个从不做系统调用的死循环程序仍然会被系统打断，它的执行时间片最终会在时钟中断里耗尽。

状态机的最后一条出口是退出，do_exit() 会先把 PF_EXITING 标志打上，然后依次释放内存映射、文件描述符、文件系统结构、信号处理表等资源，再调用 exit_notify() 决定退出状态，最后通过 do_task_dead() 把自己置成 TASK_DEAD 并调用 __schedule()，从此不再返回。

```c
/* kernel/exit.c，简化示意，仅保留主干顺序 */
void __noreturn do_exit(long code)
{
    exit_mm();
    exit_files();
    exit_fs();
    exit_notify();      /* 设置 exit_state 为 EXIT_ZOMBIE 或 EXIT_DEAD */
    do_task_dead();     /* set_special_state(TASK_DEAD) 后调用 __schedule() */
}
```

exit_notify() 会根据父进程是否还在、是否会被等待、是否设置了自动回收，把 exit_state 设成 EXIT_ZOMBIE 或者 EXIT_DEAD。EXIT_ZOMBIE 对应 ps 里的 Z，任务已经被拆得只剩下 task_struct、PID 与退出码，等待父进程调用 wait4() 来收尸；EXIT_DEAD 对应 X，任务正在被回收，通常只在极短的窗口里出现，ps 很难稳定捕捉到。

退出通知里还有一步容易被忽略的托孤逻辑，如果一个进程的父进程已经先它一步退出，内核会把它的子进程重新挂到最近的 subreaper 或者 init 进程下面，避免出现无人收尸的僵尸。PR_SET_CHILD_SUBREAPER 允许一个进程把自己声明为子进程的回收者，容器运行时与 init 进程正是靠这层机制接管孤儿进程，否则容器里的僵尸进程会一直堆积到进程表耗尽。

parent 收到 SIGCHLD 并调用 wait4() 之后，内核会调用 release_task() 释放僵尸的 task_struct、PID 与退出码，这时 /proc/<pid> 目录才会消失。如果父进程一直不 wait，僵尸就会一直留在进程表里，它不参与调度、不影响负载，但会占用 PID 与内核内存，所以统计 Z 状态数量时应该关注持续增长而不是偶尔出现的一两个。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["do_exit：置 PF_EXITING 并释放资源"] --> B["exit_notify 选择退出状态"]
    B -->|"父进程会 wait"| C["EXIT_ZOMBIE，ps 显示 Z"]
    B -->|"自动回收或无人等待"| D["EXIT_DEAD，ps 显示 X"]
    C --> E["do_task_dead：set_special_state 置 TASK_DEAD"]
    D --> E
    E --> F["__schedule 切走，函数永不返回"]
    F --> G["finish_task_switch 释放内核栈与 task_struct"]
    C -.-> H["父进程 wait4 收尸后进程表项消失"]
```

这张图里需要特别说明的是 TASK_DEAD 与 exit_state 的分工，TASK_DEAD 不在 TASK_REPORT 掩码里，用户态看到 Z 或 X 主要来自 exit_state 的投影，而不是这个调度状态本身。僵尸任务既不参与调度，也不计入 load average，更不会出现在 vmstat 的 r 或 b 列里，所以依赖负载与 CPU 的监控完全看不到僵尸堆积，必须专门统计 Z 状态的数量；这一点在 [[Linux/进程与调度/05 进程的终结与善后——exit、wait 与僵尸进程|退出与善后]] 那一篇里已经详细讨论过。

僵尸进程占用的是 task_struct、PID 编号与少量内核内存，它不会消耗 CPU，但如果父进程长期不 wait，进程表项就会持续累积，最终耗尽 PID 或者内存。与之相对，X 状态几乎无法观测，因为内核在最后一次上下文切换之后很快就会释放这个任务的全部结构，你在 ps 里看到的 X 往往只是一次极短窗口的抓拍。

需要明确的是，退出路径上的状态变化与前面那些等待状态遵循不同的规则，do_task_dead() 用 set_special_state() 设置 TASK_DEAD，是因为此时的调度切换不会再返回，也不可能被任何唤醒打断。这种「一次性的终点状态」不需要条件循环，也不需要等待队列，它只要求调度器把当前任务安全地从运行队列里摘掉，并把 CPU 交给下一个任务。

到这里，状态机的大部分出口都已经走过了，剩下的那个最让运维头疼的状态是 D，也就是 TASK_UNINTERRUPTIBLE 所表示的不可中断睡眠。它同时牵涉文件系统日志、存储设备、驱动与内存回收，还直接影响 load average 的读数，所以接下来我们把它单独拆开来看。

## D 状态：不可中断睡眠的代价与 TASK_KILLABLE 的边界

D 状态存在的理由可以归结为内核不变量，有些操作的中间状态不能被信号打断，否则其它代码就会看到不该存在的状态。文件系统提交日志时如果中途被信号切断，磁盘上可能留下互相矛盾的元数据；设备驱动操作硬件时序时如果被打断，硬件可能停在未定义状态；内存回收与页回写路径上如果被信号打断，页的引用计数与地址空间映射就会失去一致性。

在这些位置，内核面对的是一个很现实的取舍：让任务暂时不可被杀，代价是用户可能多等一会儿；允许信号打断，代价可能是数据损坏或者系统不稳定。**D 状态不是设计者忘了加信号检查，而是内核在可被打断与保持一致之间主动选择了后者。** 这个选择在正常运行时几乎不可见，因为一次磁盘写入或者一次页锁等待通常只有毫秒级，真正的问题出在等待的条件永远不成立的时候。

从生产经验看，长时间 D 状态的成因大体集中在几类。存储链路故障是最常见的一类，磁盘坏道、多路径切换失败、RAID 卡固件卡死、虚拟化平台的虚拟磁盘挂起，都会让发往设备的 I/O 迟迟收不到完成；网络文件系统是第二类，NFS 服务端失联、挂载参数选择了硬挂载、RPC 重传耗尽都会让访问该挂载点的进程停在 RPC 等待里。

这里要区分 NFS 的硬挂载与软挂载，硬挂载在服务端无响应时会持续重试，进程可能长时间停在 D 状态，但通常能用 SIGKILL 通过 TASK_KILLABLE 路径清理；软挂载在超时后会返回 EIO，代价是可能读到不完整的数据，挂载参数的选择本质上是在可用性与一致性之间做权衡。无论选哪一种，wchan 里看到的 RPC 等待函数都会告诉你问题出在网络存储而不是本地磁盘。

内存极度紧张时也会出现 D 状态，直接回收路径为了给分配请求腾出内存，可能需要等待脏页回写、等待页锁、甚至等待一个正在被回收的页释放引用。驱动缺陷与内核死锁属于更靠后的怀疑对象，单个或者少数进程长期 D、wchan 指向某个具体驱动函数或者锁函数时，往往说明问题已经在内核或硬件层面，而不是应用层的 I/O 模式。

```c
/* fs/jbd2/commit.c 的等待语义，简化示意 */
wait_event(j->j_wait_commit, tid >= j->j_commit_sequence);
```

上面这行等待使用 wait_event()，它默认把任务设成 TASK_UNINTERRUPTIBLE，因为日志提交的等待不能被普通信号打断，否则调用者会在日志状态未知的情况下返回错误。对比之下，NFS 的 rpc_wait_bit_killable() 与内核的 wait_on_page_bit_killable() 使用了 TASK_KILLABLE，它们允许 SIGKILL 唤醒等待，让运维在 NFS 服务端永久失联时至少能把进程清理掉。

TASK_KILLABLE 是 Linux 2.6.25 引入的组合状态，定义非常简洁，就是把 TASK_UNINTERRUPTIBLE 与 TASK_WAKEKILL 按位或在一起。它的语义是：普通信号仍然不能打断等待，但 SIGKILL 可以匹配 TASK_WAKEKILL 位，从而把任务从睡眠中唤醒并让它处理致命信号。

```c
/* include/linux/sched.h */
#define TASK_KILLABLE   (TASK_WAKEKILL | TASK_UNINTERRUPTIBLE)
```

```c
/* kernel/signal.c，简化示意 */
void signal_wake_up_state(struct task_struct *t, unsigned int state)
{
    set_tsk_thread_flag(t, TIF_SIGPENDING);
    if (!wake_up_state(t, state | TASK_INTERRUPTIBLE))
        kick_process(t);
}
```

这段代码展示了致命信号穿透不可中断等待的机制，wake_up_state() 只有在目标状态与传入掩码有交集时才会把任务置回 TASK_RUNNING。普通信号只会传入 TASK_INTERRUPTIBLE，所以它在 TASK_UNINTERRUPTIBLE 上匹配失败；SIGKILL 会额外带上 TASK_WAKEKILL，正好命中 TASK_KILLABLE 里预置的那个位，于是等待被打断，进程回到用户态后处理致命信号。

这个设计的巧妙之处在于它没有新增调度逻辑，只是给唤醒掩码里加了一个位，让致命信号能够穿透原本不可中断的等待。Matthew Wilcox 当年推动这项改动，正是为了解决 NFS 服务器失联时大量进程卡在 D 状态、kill -9 也杀不掉的运维困境，随后越来越多的等待点从纯 TASK_UNINTERRUPTIBLE 迁移到了 TASK_KILLABLE。

不过，TASK_KILLABLE 并没有把 D 状态问题彻底解决，它只是把不可杀的范围缩小了。内核里仍然存在必须使用纯 TASK_UNINTERRUPTIBLE 的位置，例如日志提交等待、某些锁的释放路径、设备驱动的关键时序段，因为这些位置即使收到 SIGKILL 也不能在中途退出，否则清理逻辑会破坏不变量。

所以你在生产上遇到杀不掉的 D 状态进程时，第一件事应该是判断它到底停在哪种等待上，wchan 里带 killable 字样的函数通常说明它用的是 TASK_KILLABLE，可以尝试 kill -9；wchan 显示 jbd2_log_wait_commit 这类函数则说明它卡在无法中断的日志等待上，能做的只有恢复存储或者隔离节点。从 ps 的字母上你区分不了这两种情况，它们都显示为 D，必须借助 wchan、内核栈或者源码路径来确认。

与 D 状态经常一起被提到的还有 TASK_IDLE，它是 TASK_UNINTERRUPTIBLE 与 TASK_NOLOAD 的组合，2015 年由 Peter Zijlstra 在提交 80ed87c8a9ca 中引入。这个状态的主要使用者是工作队列的内核线程，它们在无事可做时不想用 TASK_INTERRUPTIBLE 伪装成等待，因为 TASK_UNINTERRUPTIBLE 会被计入 load average，而几百个空闲的 kworker 显然不应该让负载看起来很高。

TASK_NOLOAD 这个修饰位就是给负载统计看的，它在 task_contributes_to_load() 里被排除，组合出来的 TASK_IDLE 因此既保持了不可被信号打断的语义，又不会污染负载指标。ps 里看到的 I 状态通常是内核线程的空闲态，普通用户进程很少主动进入 TASK_IDLE，如果你看到大量用户进程显示 I，应该检查它是不是在通过某些内核接口等待工作。

**ps 里的 D 只说明任务不可中断地等待，不能说明它卡在磁盘、NFS 还是锁上。** 同样是 D，wchan 可能指向 rpc_wait_bit_killable、jbd2_log_wait_commit、__lock_page_or_retry 或者某个驱动的等待函数，只有把等待点看清楚，才能判断该修存储、修驱动，还是只能隔离节点。

```bash
$ cat /proc/loadavg
38.42 35.10 27.63 4/1824 91237
$ ps -eo stat --no-headers | grep -c '^D'
37
$ vmstat 1 3
procs -----------memory---------- ---swap-- -----io---- -system-- ------cpu-----
 r  b   swpd   free   buff  cache   si   so    bi    bo   in   cs us sy id wa st
 2 37      0 812344  12345 456789    0    0     0     0 1200 8500  5  1 93  1  0
```

上面这组输出把负载、D 状态数量与运行队列放在了一起，load average 的 38.42 与 ps 统计到的 37 个 D 状态进程数量级吻合，而 vmstat 的 r 只有 2、b 是 37，说明系统里几乎没有什么可运行任务在抢 CPU，绝大部分等待都发生在不可中断睡眠上。/proc/loadavg 的第四个字段是当前可运行任务数与系统总任务数之比，第五个字段是最近创建的 PID，前三个数字则是 1 分钟、5 分钟、15 分钟的指数加权移动平均。

load average 的真实定义是处于 TASK_RUNNING 或者 TASK_UNINTERRUPTIBLE 状态的任务数的指数加权移动平均，计算逻辑位于 kernel/sched/loadavg.c。这个设计在历史上是有道理的，那个年代的 I/O 很慢，等待磁盘确实意味着系统很忙；但在今天，一块 NVMe 的等待是微秒级，一条失联的 NFS 连接却可能让进程等上几分钟，两者在负载指标里却被赋予同样的权重。

这也就解释了「负载高但 CPU 很空」这个经典现象，如果只看 CPU 使用率，一台有几十个 D 状态进程的机器看起来闲得发慌，只有把 load average、vmstat 的 b 列、D 状态进程数与 I/O 压力指标放在一起看，才能判断等待的性质。需要补充的是，vmstat 的 wa 列只统计 CPU 因等待块设备 I/O 而空闲的时间占比，NFS 远程等待、驱动内部等待或者内存回收等待不一定会体现在 wa 上，所以「D 多但 wa 低」并不能直接推出「一定是驱动或锁」的结论。

从内核实现看，负载统计在每个 CPU 的运行队列上维护 nr_uninterruptible 计数，任务进入 TASK_UNINTERRUPTIBLE 时计数增加，被唤醒时减少，TASK_NOLOAD 修饰的任务不会进入这个计数。TASK_KILLABLE 包含 TASK_UNINTERRUPTIBLE 位，所以它仍然会被计入负载；只有 TASK_IDLE 这种明确带有 NOLOAD 位的组合才会被排除在外。

在容器场景里还有一个经常让人误判的边界，load average 并不是按 PID 命名空间隔离的，容器里读 /proc/loadavg 看到的是宿主机的全局负载，而容器自己的 CPU 配额与节流信息在 cgroup 的 cpu.stat 里。要判断一个容器的进程是不是被其它负载影响，应该看 cgroup 的 cpu.stat、cpu.pressure 以及容器内的调度等待时间，而不是拿宿主机的 load average 当自己的指标。

D 状态堆积最危险的地方在于它会向外扩散，而且扩散链条上的每一步都会让止损变得更困难。起点往往是一次存储抖动，写入延迟从几百微秒升到几秒，应用进程陆续进入 D 状态；这些进程虽然不消耗 CPU，但它们持有的数据库连接、内存缓冲区、打开的文件描述符一个都没有释放，几百个进程卡住就意味着几百个连接被占住。

接着是上游积压，调用这个服务的客户端开始等待，客户端的连接池被占满，其它请求跟着排队，故障从单个服务扩散到整条调用链。此时运维看到负载告警，第一反应通常是扩容，但新启动的实例同样要访问那块抖动的存储，于是很快也进入 D 状态；**扩容解决不了 D 状态，因为新实例面对的是同一块失联的存储。**

最麻烦的是止损手段也可能失效，停止服务时运行时发出 SIGTERM，处于 D 状态的任务根本不会回到用户态处理信号；等待超时后发出 SIGKILL，如果这些等待是纯 TASK_UNINTERRUPTIBLE 的，内核同样不会唤醒它们。于是重启流程本身也卡住了，运维陷入既不能恢复也不能重启的僵局，这也是为什么在故障发生前就要确认关键等待点是否可杀、在重启前要先把 wchan 与内核栈收集下来。

围绕 D 状态的监控应该尽量区分「进程在等什么」与「系统有多忙」这两件事，负载指标回答的是后者，wchan 聚合、内核栈与 I/O 压力指标回答的是前者。PSI（Pressure Stall Information）在较新的内核里提供了 /proc/pressure/cpu、/proc/pressure/memory 与 /proc/pressure/io 三个入口，用「任务因为资源等待而损失的时间比例」来描述压力，通常比 load average 更贴近 D 状态带来的实际影响。

```bash
$ cat /proc/pressure/io
some avg10=42.18 avg60=31.07 avg300=18.42 total=1289345621
full avg10=28.73 avg60=19.55 avg300=10.86 total=812445901
```

上面输出里的 some 表示至少有一个任务因为 I/O 而停顿的时间比例，full 表示所有可运行任务都因为 I/O 而停顿的时间比例，avg10、avg60、avg300 分别是 10 秒、60 秒、300 秒的滑动平均，total 是累计微秒数。与 load average 相比，PSI 直接把「等待导致的停顿」与「CPU 真的在干活」区分开，一台存储抖动的机器往往在 PSI 上反应得更早也更准确。

内核自己还内置了一个针对 D 状态的看门狗，hung task detector 由 khungtaskd 内核线程周期性扫描，发现有任务在不可中断睡眠里停留超过阈值时，会把任务名、PID、调用栈与阻塞时长打印到 dmesg。这个阈值由 kernel.hung_task_timeout_secs 控制，默认值是 120 秒，设为 0 可以关闭，生产环境里它常常是最先敲响警钟的那个机制。

需要注意的是，hung task 的告警只覆盖不可中断睡眠，而且它是事后告警，任务真正卡死 120 秒之后才打印日志；它也不能区分正常的慢 I/O 与真正的死锁，所以看到告警之后仍然要结合 wchan、stack 与存储侧指标判断。把告警当作线索而不是结论，才能避免把一次短暂的存储抖动误判成内核死锁。

把 D 状态的机制、成因与后果放在一起看，你会发现它并不是一个孤立的异常状态，而是内核不可中断等待语义在外部资源失联时被放大的结果。理解了这一点，接下来的问题就变成了：当故障真的发生时，你怎样用 /proc、wchan、stack 与 schedstat 把「谁卡住了、卡在哪个函数、卡了多久、是否可杀」这四个问题回答清楚。

## /proc、wchan、schedstat：把瞬时状态变成可复核的证据

/proc 里的状态字段是读取那一刻的快照，这一点在排查时怎么强调都不过分。一个进程可能在你读取 status 与读取 wchan 之间从 D 状态回到 R 状态，于是两个文件给出的信息互相矛盾；多线程进程上这个问题更明显，/proc/<tgid>/status 的 State 反映的是主线程，工作线程的状态需要到 /proc/<tgid>/task/<tid>/status 里逐个查看。

**读 /proc 的正确姿势是连续采样并交叉验证，而不是把某一瞬间的字母当成结论。** 短命的 D 状态可能在你两次读取之间就消失了，长命的 D 状态则会在连续采样里稳定出现，只有把时间维度加上去，你才能区分正常 I/O 等待与真正的卡死。

多线程进程的状态观测尤其容易出错，/proc/<tgid>/status 里的 Threads 给出线程组里的执行流数量，但 State 只代表主线程；一个主线程在 epoll_wait 里睡觉、工作线程全卡在 D 状态的服务，看主线程状态会得出完全相反的结论。正确的做法是先读 Threads 判断是不是多线程，再遍历 /proc/<tgid>/task/*/status 统计每个线程的状态分布。

还有一个字段经常被误认为是 wchan 的机器可读版本，/proc/<pid>/stat 的第 35 个字段在旧内核里确实输出过 wchan 地址，但从很多年前开始它只输出一个 0 或 1 的标志，表示这个进程是否有可用的 wchan 信息。真正的函数名需要读取 /proc/<pid>/wchan，不要把 stat 里的那个数字当成内核地址去解析。

要回答「卡在哪个函数」这个问题，最轻量的入口是 /proc/<pid>/wchan，它通过 get_wchan() 取出任务保存的调用点并解析成符号名。wchan 的读取要经过 ptrace 读权限检查，跨用户读取通常只能看到 0；内核还需要 CONFIG_KALLSYMS 才能把地址解析成函数名，否则你拿到的可能是十六进制地址或者一个 0。

```bash
$ ps -eo pid,stat,wchan:28,comm | awk '$2 ~ /^[DK]/'
  PID STAT WCHAN                        COMMAND
 3188 D    rpc_wait_bit_killable        nfs_client
  991 D    jbd2_log_wait_commit         python3
 1044 D    __lock_page_or_retry         dd
```

上面输出里的 wchan 已经把三个进程的等待点分开了，3188 卡在 NFS 的 RPC 等待上、991 卡在 ext4 日志提交上、1044 卡在页锁上。wchan 只能告诉你一个函数名，真正要确认调用链还需要 /proc/<pid>/stack，它会把完整的内核栈打印出来，但读取权限更严格，需要 ptrace attach 权限与 CONFIG_STACKTRACE，在容器里还受 seccomp 与 ptrace_scope 限制。

```bash
$ sudo cat /proc/3188/stack
[<0>] rpc_wait_bit_killable+0x2d/0x70
[<0>] __rpc_execute+0x9a/0x270
[<0>] rpc_run_task+0x8c/0x110
[<0>] nfs_wait_on_request+0x6d/0x90
```

内核栈里的第一行往往指向当前睡眠点，下面的几行是它的调用者，从 nfs_wait_on_request 到 rpc_run_task 再到 __rpc_execute，整条 NFS 等待链一目了然。需要明确的是，读 stack 会短暂地停顿目标任务或者需要获取任务栈的引用，在高频轮询的脚本里不要反复读取，故障现场收集一次就够，重启之后这些线索会全部消失。

单个查看 wchan 的效率很低，排查 D 状态堆积时更有价值的做法是按等待点聚合，看清这是「一个共性问题」还是「许多独立问题」。如果几百个进程卡在同一个 wchan 上，说明根因单一、影响面集中，处理方向很明确；如果几十个进程分散在十几个不同的函数上，更可能是系统级资源枯竭，需要转向内存、锁或者调度的宏观观测。

```bash
#!/bin/sh
# 按 wchan 聚合 D 与 K 状态进程，快速识别共同等待点
ps -eo pid,stat,wchan:32,comm --no-headers \
  | awk '$2 ~ /^[DK]/ {print $3}' \
  | sort | uniq -c | sort -rn
```

这段脚本只做了一件事，把 D 与 K 状态进程的 wchan 取出来排序计数，输出里数量最多的那个函数通常就是本次故障的主线。需要注意 wchan 的输出宽度被限制在 32 个字符，过长的符号会被截断，遇到截断时用 /proc/<pid>/stack 单独确认即可。

如果想知道一个任务是「在跑」还是「在排队」，/proc/<pid>/schedstat 提供了三个比 stat 更聚焦的字段，需要内核开启 CONFIG_SCHEDSTATS。按照内核文档 Documentation/scheduler/sched-stats.rst 的定义，三个字段依次是任务在 CPU 上实际运行的时间、在运行队列上等待的时间，以及被调度运行的次数，单位分别是纳秒与次。

```bash
$ cat /proc/12345/schedstat
874239112000 512039000 4821
```

上面这组数字表示任务累计运行了约 874 秒、在运行队列上等待了约 0.512 秒、被调度运行了 4821 次，等待时间与运行时间之比约为 0.06%，说明它拿得比较稳，没有严重的排队问题。如果第二个字段远大于第一个字段，说明任务大量时间花在等 CPU 上，原因可能是 CPU 资源紧张、优先级过低或者被绑在了一个很忙的核上；如果第一个字段远大于第二个字段，说明任务拿到 CPU 就能跑，瓶颈在它自己的计算或者阻塞，而不是调度器。

需要纠正一个流传很广的字段顺序错误，很多文章把 schedstat 的第一个字段说成等待时间、第二个字段说成运行时间，实际内核文档的顺序正好相反，第一个是 CPU 运行时间，第二个才是运行队列等待时间。字段顺序一旦记反，你算出来的结论会完全反转，在写监控脚本前最好用文档与内核源码核对一遍，并且对两次采样做差而不是直接读累计值。

由于 schedstat 是累计计数，实际使用时需要采样两次做差，下面这段命令把两次采样之间新增的运行时间与等待时间打印出来，可以直接看出任务的等待比例。

```bash
$ a=$(cat /proc/12345/schedstat); sleep 2; b=$(cat /proc/12345/schedstat)
$ echo "$a" | awk '{print "before:", $0}'
$ echo "$b" | awk '{print "after:", $0}'
```

两次输出的前两个字段相减就得到这两秒内新增的 CPU 运行时间与排队时间，第三个字段相减得到新增的时间片次数。如果等待时间的增量接近甚至超过运行时间的增量，说明任务在这段时间里拿 CPU 的难度很大，接下来就该把 schedstat 与 vmstat 的 r 列、上下文切换计数放在一起看了。

/proc/<pid>/status 里的 voluntary_ctxt_switches 与 nonvoluntary_ctxt_switches 则从另一个角度描述等待性质，前者是任务主动调用 schedule() 让出 CPU 的次数，后者是被抢占或者时间片耗尽的次数。自愿切换很高说明它在频繁睡眠等待，可能在等 I/O、等锁或者等条件变量；非自愿切换很高说明它频繁被抢占，通常指向 CPU 竞争。

```bash
$ grep -E '^(voluntary|nonvoluntary)_ctxt_switches' /proc/12345/status
voluntary_ctxt_switches:	182734
nonvoluntary_ctxt_switches:	2451
```

这组计数里自愿切换远高于非自愿切换，说明任务主要时间花在主动睡眠上，而不是被别人抢走 CPU；结合 wchan 就能进一步判断它是在等磁盘、等锁还是等网络。需要留意的是这两个计数从进程创建开始累计，同样需要采样两次做差，单次读取的绝对值只能用来做粗略对比。

这两个计数单独看很容易误判，高自愿切换既可能来自磁盘 I/O，也可能来自 futex 锁竞争，必须结合 wchan 或者 off-CPU 分析才能定位。pidstat -w 1 可以把两个计数按秒展开成增量，配合任务名观察变化趋势；如果要看每次切换的完整调用栈，就需要 tracepoint 与 eBPF 工具，相关的观测方法我在 [[Linux/性能工程/03 eBPF 与动态追踪——kprobe、tracepoint 与 OFF-CPU 分析|eBPF 与动态追踪]] 那一篇里已经展开过。

```bash
# 用 sched_switch 观察任务切出时的状态分布
$ sudo bpftrace -e 'tracepoint:sched:sched_switch { @[args->prev_comm, args->prev_state] = count(); }'
```

这段 bpftrace 脚本统计每个任务名切出时的 prev_state 值，你可以在输出里看到 0x2 对应的不可中断睡眠、0x102 对应的可杀等待或者 0x402 对应的空闲等待，具体取值取决于内核版本的位定义。tracepoint 的采样比反复读 /proc 精确得多，代价是需要 root 权限与一定的性能开销，生产环境应该短时间抓取并控制过滤条件。

面对一台出现状态异常的机器，可以把前面的工具整理成一条排查链，先看负载与 CPU 是否背离，再数 D 状态进程，然后按 wchan 聚合等待点，最后用内核栈确认调用链。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["负载高但 CPU 空闲"] --> B["统计 D 状态数量：ps 与 vmstat 的 b 列"]
    B --> C["按 wchan 聚合，找出数量最多的等待点"]
    C --> D["读取 /proc/pid/stack 确认完整调用链"]
    D --> E{"等待点是否集中在存储、NFS 或块层"}
    E -->|"是"| F["查存储延迟、dmesg、挂载参数与多路径状态"]
    E -->|"否"| G["查内存回收、驱动或锁，收集现场后再隔离节点"]
    B --> H["用 schedstat、切换计数与 PSI 交叉验证等待时长与压力"]
```

从上图不难看出，这条链路的每一步都在缩小怀疑范围，先确认等待确实发生在不可中断睡眠上，再把范围收窄到某个共同的等待函数，最后才去判断是外部存储问题还是内核自身问题。排查过程中要尽量保留原始输出，尤其是重启前的那一份，因为很多指标与调用栈在 node 重启之后就不复存在了。

最后把几个容易误判的地方收拢一下，D 状态并不等于故障，短时间的 D 是磁盘读写、页锁与日志提交的正常表现，判断异常要看持续时间与数量分布；R 状态多也不等于 CPU 不够，可能只是运行队列长；Z 状态不会出现在 load average 与 vmstat 的 r、b 列里，必须单独统计；/proc 读到的状态永远是瞬时快照，比较状态变化应该用连续采样或者 tracepoint。

从版本边界看，5.x 与 6.x 在状态位上增加了不少修饰位，TASK_RTLOCK_WAIT、TASK_FREEZABLE、TASK_FROZEN 都不会单独映射成用户可见字母，6.12 合入主线的 PREEMPT_RT 也让可抢占范围发生了变化；/proc/schedstat 的字段顺序虽然多年稳定，但采样与解释仍然要以目标机器的内核文档为准。排查之前先确认内核版本，再决定相信哪一份定义。

到这里，状态机的完整路径已经走完，从 R 到 S、D、T、t，再到 Z 与 X，每一个字母背后都有一组内核位与一组唤醒规则。下一篇文章我们要讨论的线程，会让这条状态机出现一个有趣的变化：同一个进程里的多个 task_struct 各自拥有自己的状态，却共享同一个地址空间，它们之间怎样协作，正是 [[Linux/进程与调度/07 线程的真相——Linux 为什么没有真正的线程|线程的真相]] 要回答的问题。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 进程状态机的完整生命周期，从 ps 里的一个字母一直追到 task_struct 里的位掩码与 exit_state 字段。我们先看清了用户可见状态与内核状态全集之间的映射，知道了 TASK_KILLABLE 仍然显示为 D、TASK_IDLE 显示为 I，也知道了 task_state_index() 如何用 TASK_REPORT 掩码把组合状态折算成可见字母；接着我们走过了睡眠与唤醒的完整路径，理解了先设状态再查条件的顺序、set_current_state 的屏障、等待队列的循环与丢失唤醒的双重保险。

随后我们进入抢占、停止、跟踪与退出这几条出口，看到了 TIF_NEED_RESCHED 的置起与检查如何让一个运行中的任务让出 CPU，看到了 TASK_STOPPED 与 TASK_TRACED 的区别，也看到了 do_exit() 如何通过 exit_state 与 TASK_DEAD 完成最后一次上下文切换。在 D 状态那一节里，我们把不可中断睡眠的代价拆成了不变量、负载统计与止损手段三件事，解释了 TASK_KILLABLE 与 TASK_IDLE 各自修补了什么，最后落到 /proc、wchan、stack、schedstat 与 PSI 这些可以复核的观测入口上。

**状态机的本质，是内核把「能不能被调度、能不能被信号打断、算不算负载」这三个问题编码进位掩码，再按需投影给用户态的一份契约。** 理解这份契约之后，你在 ps 里看到的字母就不再是一个需要背诵的符号，而是一份带着边界与缺口的摘要；你也就能明白，排查状态相关问题的时候，真正要问的不是「它为什么是 D」，而是「它停在哪个等待点、这个等待点为什么不可中断、我能不能安全地把它拉出来」。

在下一篇文章中，我们会把视角从单个 task_struct 扩展到一组 task_struct，看看 Linux 如何用共享资源的执行流来实现线程，以及线程组、Tgid 与 futex 是怎样把 POSIX 的线程语义落到内核机制上的；再往后一篇，我们会沿着调度器从 O(n) 到 CFS 再到 EEVDF 的演进，看这些状态位最终怎样被调度策略消费。

## 参考资料

1. Linux Kernel 源码，`include/linux/sched.h`、`fs/proc/array.c`、`kernel/sched/core.c`、`kernel/sched/loadavg.c`、`kernel/exit.c`、`kernel/signal.c`: https://github.com/torvalds/linux
2. Linux Kernel 文档，*Scheduler Statistics*（`/proc/<pid>/schedstat` 字段定义）: https://docs.kernel.org/scheduler/sched-stats.html
3. Linux Kernel 文档，*Pressure Stall Information*: https://docs.kernel.org/accounting/psi.html
4. `proc(5)`、`ps(1)`、`kill(2)`、`wait(2)`、`ptrace(2)`、`clone(2)` manual pages: https://www.kernel.org/doc/man-pages/
5. Robert Love, *Linux Kernel Development*, 3rd Edition, Chapters 3-4, Addison-Wesley, 2010.
6. Mel Gorman, *Understanding the Linux Virtual Memory Manager*, Chapter 10, Prentice Hall, 2004.
7. Brendan Gregg, *Systems Performance*, 2nd Edition, Chapter 6, Addison-Wesley, 2020.
8. Peter Zijlstra, *sched/wait: Introduce TASK_NOLOAD and TASK_IDLE*, Linux 内核提交 80ed87c8a9ca, 2015; Matthew Wilcox, *TASK_KILLABLE* 相关补丁, Linux 2.6.25, 2008.
