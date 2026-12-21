---
title: "07 线程的真相——Linux 为什么没有真正的线程"
date: 2026-12-21
tags: [Linux, 内核, 并发编程, 运维]
keywords: [线程, task_struct, clone, CLONE_THREAD, TGID, 线程组, NPTL, LinuxThreads, pthread, TLS, TCB, futex, FUTEX_WAIT, 栈, "1:1 模型", 轻量级进程]
aliases: [Linux 线程模型, 轻量级进程 LWP, NPTL 原理, pthread 实现原理, Linux 没有真正的线程]
---

# 07 线程的真相——Linux 为什么没有真正的线程

**摘要：**

在上一篇文章中，我为你详细讲解了进程状态机与 task_struct 的 __state 如何决定一个任务何时可运行、何时睡眠、何时退出；那一篇里每个 task_struct 都像是一个独立的执行流，而今天我们要讨论的线程，会让同一个进程里出现多个各自拥有状态、却共享地址空间与资源的 task_struct。很多资料用「Linux 没有真正的线程」来概括 Linux 的线程模型，这句话流传很广却容易被误读：内核里确实没有独立的线程对象类型，但从 NPTL 进入 Linux 2.6 之后，Linux 提供的 POSIX 线程语义是完整的。本文沿着这条线索展开，先回溯 LinuxThreads 用进程模拟线程的七年错位及其四个致命缺陷，再看 NPTL 如何用线程组、TGID、信号粒度与 futex 补齐缺失的抽象；随后拆开 clone 的 flags 清单、pthread 库负责的栈与 TLS、线程创建与退出的同步协议，最后回到 1:1 模型的代价与边界，解释为什么用户态协程会在多年之后回归。

## 内核里没有线程，只有共享资源的 task_struct

在上一篇文章中，我为你详细讲解了 [[Linux/进程与调度/06 进程状态机——TASK_RUNNING 到 TASK_DEAD 的完整生命周期|进程状态机]] 里那些状态位怎样在 task_struct 上变化，也看到了一个任务怎样从创建走到退出。今天我们把视角从单个 task_struct 扩展到一组 task_struct，看看 Linux 究竟用什么方式表达「同一个进程里的多个执行流」。

「Linux 没有真正的线程」这句话如果只允许保留一个限定词，那个词应该是「内核」。从内核的角度看，创建线程与创建进程走的是同一个系统调用 clone，创建出来的是同一种对象 task_struct，调度器对它们的处理方式也完全相同，内核里没有 struct thread 这样的类型，也没有一张单独的线程表。

从用户态的角度看，pthread_create()、pthread_mutex_t、pthread_cond_t、线程局部存储、线程取消与 pthread_kill 这些接口都符合 POSIX.1-2001 的线程标准。一个可移植的 C 程序在 Linux 上使用线程时，它面对的就是标准的 POSIX 线程，而不是某种残缺的替代品。

把这两点合起来，准确的表述应该是：Linux 内核不提供线程作为一种独立实体，而是让多个 task_struct 共享地址空间、文件表与信号处置表，从而在用户态呈现出线程的语义。**内核里只有 task_struct，线程是一组共享了地址空间、文件表与信号处置表的 task_struct。**

这个表述与「没有真正的线程」的差别不只是措辞，它指明了三条具体的事实。线程的「轻量」来自共享而不是来自某种特殊机制，共享的资源越多，创建与切换时要复制的结构就越少；内核需要额外引入线程组这一层抽象，才能让信号、统计与进程级资源符合 POSIX 的期望；用户态必须配合，getpid() 返回线程组号而不是内核内部的线程号，正是内核与 libc 共同遵守的约定。

有些说法还会把线程称为轻量级进程（Lightweight Process，LWP），这个名字在 ps 与 top 的输出里仍然能看到。LWP 这个叫法恰好说明了 Linux 的线程观：它首先是一个可被调度、可被统计的 task_struct，然后才因为共享资源而成为线程。

先看一个最直观的现象，一个多线程进程在 ps 里默认只显示一行，加上 -L 之后会展开成多行，每一行对应一个线程。

```bash
$ ps -eLf | grep nginx | head -n 4
UID   PID  PPID   LWP  NLWP CMD
www   812     1   812     4 nginx: worker process
www   812     1   813     4 nginx: worker process
www   812     1   814     4 nginx: worker process
www   812     1   815     4 nginx: worker process
```

这段输出里的 PID 是线程组号，四行的 PID 都是 812；LWP 是每个线程自己的编号，依次是 812、813、814、815；NLWP 是线程组里的线程总数，四行都显示 4。ps 默认只显示 PID 那一行，是因为它把整个线程组当成一个进程来呈现，而 -L 打开了逐线程视图。

同样的结构在 /proc 下看得更清楚，/proc/812 是线程组目录，/proc/812/task 下面按线程编号列出每个执行流的目录，每个 task 目录里都有自己的 status、stat、wchan 与 comm。

```bash
$ ls /proc/812/task
812  813  814  815
$ cat /proc/812/task/814/comm
nginx: worker process
```

这段输出说明线程号 814 在 /proc 里是一个完整的任务目录，它可以有自己的状态、自己的内核栈与自己的一份 /proc 统计文件。你在 /proc/812 里看到的是线程组视角的汇总信息，而 /proc/812/task/814 里看到的是单个执行流视角的细节。

理解了这一点，再看内核里创建线程的调用就顺理成章了。fork()、vfork() 与 clone() 在 Linux 内核里最终都汇聚到 copy_process()，区别只在于 clone 的 flags 参数决定新任务共享哪些资源、是否加入调用者的线程组。

那么，为什么内核不干脆设计一个独立的 struct thread，而是坚持用共享资源的 task_struct 呢？答案藏在调度器的统一性里，调度、信号、cgroup、审计、procfs 这些子系统都只需要面对一种可调度实体，任何共享资源的差异都可以用指针与引用计数表达，内核因此省掉了为线程与进程各写一套逻辑的成本。

统一模型也带来了代价，线程组、TGID、信号共享、组退出这些概念都不是调度器自然产生的，而是为了在单一任务模型上补齐 POSIX 语义后加上去的补丁。理解这些补丁是怎么一层层加上去的，比记住「Linux 线程就是共享资源的进程」这句结论更有价值，接下来我们就从 1990 年代的那段历史说起。

内核里的内核线程同样是用 task_struct 表示的，kthreadd 会为工作队列、内存回收、设备驱动创建这些只在内核态运行的任务，它们没有用户地址空间，却与用户进程共享同一套调度与状态机制。**线程的轻来自共享资源，而不是来自一种特殊的调度实体。** 内核线程的存在进一步说明，task_struct 描述的是一种可调度的执行流，进程与线程只是这组执行流在资源共享方式上的不同配置。

线程组里的主线程在 /proc 里扮演着组代表的角色，/proc/<tgid> 目录指向的就是组内的 leader，而其它线程通过 /proc/<tgid>/task/<tid> 寻址。一个多线程进程即使主线程已经退出，只要还有其它线程存活，线程组号与进程视图仍然存在，这也是为什么你偶尔会看到一个进程的 leader 状态与工作线程状态完全不同的快照。

ps 输出里的 LWP 列与 top -H 的逐线程视图背后都是同一个对象，只是呈现方式不同；如果嫌 ps -L 的输出太长，可以用 ps -T -p <pid> 只展开指定进程的线程，或者直接读 /proc/<pid>/task 目录。理解了 task_struct 与线程组的关系之后，我们再回头看 LinuxThreads 那段历史，就能明白为什么用进程模拟线程会在语义上处处碰壁。

## 从 LinuxThreads 到 NPTL：一次用进程模拟线程的错位

要理解那句流行语的来历，必须回到 1990 年代。1995 年 IEEE 发布 POSIX.1c（后来并入 POSIX.1-2001），第一次为 Unix 系统定义了统一的线程接口，这份标准对内核设计提出了四条硬性要求：线程共享进程地址空间，getpid() 在同一个进程的所有线程里返回相同值，信号可以定向投递给单个线程，线程的创建与销毁不干扰父进程的 SIGCHLD 处理。

1996 年 Xavier Leroy 实现了 LinuxThreads，它没有改动内核，而是用当时已有的 clone 能力在用户态模拟线程。每个线程都是一个由 clone 创建、共享地址空间的进程，另外再创建一个管理线程（Manager Thread）负责协调线程的创建、销毁与信号分发，所有信号先发给管理线程，再由它转发给目标线程。

这套实现能够在当时的 Linux 上立刻使用，原因在于它只依赖 clone 的 CLONE_VM、CLONE_FS、CLONE_FILES 与 CLONE_SIGHAND 这几个标志，不需要内核新增任何东西。它也因此在七年里成为 Linux 上事实标准的线程库，但那句「Linux 没有真正的线程」正是这七年的真实写照。

问题出在一个根本性的错位上：POSIX 要求的是「一个进程内的多个线程」，LinuxThreads 提供的是「多个共享地址空间的进程」，两者在语义上并不等价。内核里没有线程组这一层，每个线程在进程树、PID 命名空间与信号投递里都是一个独立的进程，库层面无论怎么包装都无法把已经分裂的语义重新合并回去。

第一个缺陷是 getpid() 返回值不一致。LinuxThreads 的每个线程都是独立的 task_struct，当时内核的 getpid 系统调用返回的是当前任务的 PID，于是同一个进程里的不同线程会拿到不同的进程号，依赖 getpid() 作为进程标识的代码在迁移到线程环境后立刻失效。

第二个缺陷是信号语义混乱。POSIX 要求信号可以定向发给某个线程，进程级信号也应该由进程统一处理，而 LinuxThreads 只能靠管理线程中转信号；它内部还要占用 SIGUSR1、SIGUSR2 之类的信号来做线程调度与取消，用户的信号处理函数与库内部的信号处理很容易互相踩踏。

第三个缺陷是 SIGCHLD 干扰。线程退出时在进程树上是子进程退出，父进程会收到一个 SIGCHLD，应用如果安装了 SIGCHLD 处理函数去等待子进程，就可能把线程退出误当成子进程退出，或者反过来丢掉真正的子进程状态。这个问题在多线程程序里会表现得非常诡异，因为线程的创建与销毁频率远高于进程。

第四个缺陷是进程级资源不一致。在一个线程里调用 exit() 不会结束整个线程组，任务退出时清理也只在单线程范围内展开，进程级的定时器、资源限制、父进程关系与线程之间没有统一的所有者。这些行为加在一起，使得 LinuxThreads 在长时间运行的服务器程序里极不可靠，也解释了为什么当年很多资料奉劝开发者「在 Linux 上不要用线程」。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph LT["LinuxThreads：多个独立进程共享地址空间"]
        M["管理线程"] --> T1["线程 A，独立 PID"]
        M --> T2["线程 B，独立 PID"]
        T1 -.->|"共享 mm 与 files"| T2
        M -.->|"信号先到管理线程，再转发"| T1
    end
    subgraph NPTL["NPTL：一个线程组内的多个 task_struct"]
        G["线程组，共享 TGID 与 signal_struct"]
        G --> W1["线程 A，独立 TID"]
        G --> W2["线程 B，独立 TID"]
        W1 -.->|"共享 mm、files、sighand"| W2
        G -.->|"信号进入 shared_pending，由内核挑线程"| W1
    end
```

如上图所示，LinuxThreads 试图用进程加一个管理线程去模拟线程，NPTL 则承认内核里只有一种实体，转而把进程重新定义为线程组。这个转向是从「在库层面模仿语义」到「在内核层面提供语义」的转变，也是 Linux 线程模型最终成形的地方。

2003 年，同样是 Xavier Leroy 主导的 NPTL（Native POSIX Thread Library）随 Linux 2.6 与 glibc 2.3.2 发布。它解决问题的方式与 LinuxThreads 相反，不回避内核改动，而是与内核一起把线程组这一层补上，让一组共享资源的执行流在信号、统计、/proc 呈现与进程级资源上都表现为一个整体。

内核侧的关键改动包括引入 tgid（线程组 ID）字段让一组执行流拥有共同的进程号，引入 CLONE_THREAD 标志声明新执行流属于调用者的线程组，引入 CLONE_SETTLS 让线程指针可以被内核正确设置，以及更早进入内核的 futex 系统调用让用户态锁在无竞争时不必进入内核。信号投递逻辑也被改写，进程级信号先进入信号结构的共享队列，再由内核挑选一个没有阻塞该信号的线程处理。

这套设计保留了「每个执行流有独立 task_struct 与内核栈」这一实现上的简洁性，同时把「哪些东西属于进程、哪些东西属于执行流」的分界线明确下来。用户态不必再维护一个管理线程，也不必占用用户信号来做线程间通知，线程的创建与销毁改由内核与 futex 协作完成。

迁移的过程并不轻松，早期 glibc 通过 LD_ASSUME_KERNEL 环境变量让程序在运行时选择线程实现，设置成 2.4 系列的内核版本号就会退回 LinuxThreads，设置成 2.6 以上则使用 NPTL。

```bash
# 早期 glibc 的两套线程实现切换方式
$ LD_ASSUME_KERNEL=2.4.19 ./oldapp    # 退回 LinuxThreads
$ LD_ASSUME_KERNEL=2.6.0  ./newapp    # 使用 NPTL
```

这个开关的存在本身说明了两种实现的语义差异有多大，程序需要通过伪装内核版本号才能选择运行时行为。迁移中暴露的问题主要分两类，一类是依赖旧行为的代码，比如用 getpid() 的返回值作为线程标识；另一类是依赖信号总是被同一线程接收的代码，NPTL 按 POSIX 语义让内核挑选处理线程之后，这些程序开始出现随机异常。

这段历史留下的教训是，一个错误但长期存在的实现会在生态里沉淀出对错误的依赖，内核与 libc 的维护者可以相对快速地修正语义，但生态中建立在旧语义之上的代码需要数年才能清理干净。这也是为什么现代 glibc 早已只保留 NPTL，却仍然能在很多老文章里看到「Linux 没有真正的线程」这种说法。

LinuxThreads 的管理线程本身也是一个独立的进程，它负责监听线程创建与退出的内部事件，并在线程需要等待时通过信号把控制权交回管理线程。这种设计把线程管理变成了一套用户态协议，任何一个环节的信号丢失、信号被用户程序占用或者线程在信号处理中途退出，都可能让整套协议失去同步，这是它难以支撑长期运行服务的根本原因。

```c
/* LinuxThreads 时代能组合出的共享项 */
clone(fn, stack, CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND, arg);
/* NPTL 之后才有的线程组与 TLS 支持 */
clone(fn, stack, CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND
      | CLONE_THREAD | CLONE_SYSVSEM | CLONE_SETTLS, arg);
```

上面两行对比把两代线程库的差别压缩在了 flags 的增补上，LinuxThreads 只能共享地址空间、文件表与信号处置表，NPTL 则多了线程组与 TLS 这两个把多个执行流真正绑成一个进程的关键标志。**LinuxThreads 的失败说明，只靠用户态模拟补不齐内核缺失的抽象；NPTL 的解法不是绕过内核，而是把线程组这层抽象补进内核。**

从实现演进的角度看，NPTL 的设计文档与内核补丁是配套推进的，Drepper 与 Leroy 在 2003 年给出的设计里逐条列出了内核必须提供的能力，包括线程组、线程级信号、clone 的新标志、futex 与 robust futex、exit_group 系统调用以及 /proc 的线程视图。缺少其中任何一项，用户态都只能靠额外的同步与信号协议去凑，而凑出来的协议必然在边缘情况下出错。

## clone 的 flags：线程与进程只差一张共享清单

理解了 NPTL 的历史，再来看内核创建线程的接口就不会觉得神秘了。pthread_create() 在内核里的最终形态是一次 clone，glibc 把要共享的资源、新的栈顶、TLS 指针与线程标识地址一起传给内核，由 copy_process() 根据 flags 决定哪些结构共享、哪些结构复制。

```c
/* glibc 创建线程时传给内核的 flags，简化示意 */
CLONE_VM        /* 共享地址空间 mm_struct */
| CLONE_FS      /* 共享文件系统信息，包含 cwd 与 root */
| CLONE_FILES   /* 共享文件描述符表 */
| CLONE_SIGHAND /* 共享信号处置表 */
| CLONE_THREAD  /* 加入调用者的线程组 */
| CLONE_SYSVSEM /* 共享 System V 信号量撤销状态 */
| CLONE_SETTLS  /* 设置新的 TLS 指针 */
| CLONE_PARENT_SETTID   /* 把新任务 ID 写到父进程指定地址 */
| CLONE_CHILD_CLEARTID  /* 线程退出时清空该地址并触发 futex 唤醒 */
```

这串标志里，前六个决定共享什么，后三个解决创建与退出时的同步问题。对照 fork() 只传一个 SIGCHLD 的调用，你可以看到线程与进程的差别全部体现在这张共享清单上，而不是走了另一条代码路径。

| 标志 | 共享的内核对象 | 不共享时的行为 |
| :--- | :--- | :--- |
| `CLONE_VM` | `mm_struct` | 复制页表，建立写时复制 |
| `CLONE_FS` | `fs_struct` | 复制工作目录与根目录 |
| `CLONE_FILES` | `files_struct` | 复制文件描述符表 |
| `CLONE_SIGHAND` | `sighand_struct` | 复制信号处置表 |
| `CLONE_THREAD` | `signal_struct` 与线程组 | 新建独立的进程级信号状态 |
| `CLONE_SYSVSEM` | 信号量撤销列表 | 复制一份撤销记录 |
| `CLONE_SETTLS` | 无，设置 TLS 基址 | 沿用父任务的 TLS 指针 |
| `CLONE_PARENT_SETTID` | 无，写入父进程内存 | 由父线程根据返回值自行写入 |
| `CLONE_CHILD_CLEARTID` | 无，退出时清零并唤醒 | 退出时不做用户态通知 |

这张表回答了「线程共享什么」，但它更值得从反方向读一遍，不共享的正是「一个执行流之所以是独立执行流」的部分。每个 task_struct 有自己的 `thread_struct` 保存寄存器现场、自己的内核栈、自己的用户栈指针，TLS 指针、信号掩码、CPU 亲和性、nice 值、调度策略与 comm 也都存放在各自的任务结构里，不会因为共享而变成同一份。

一个常被忽略的细节是 CLONE_THREAD 的隐含效果，它并不直接共享某个结构，而是声明新执行流属于调用者所在的线程组。加入线程组之后，新任务与调用者共享同一个 `signal_struct` 与同一个 tgid，内核在退出信号、进程组、会话、资源限制与统计口径上把它们视为一个整体。

clone 的 flags 并不是任意组合都合法，内核在 copy_process() 里检查了几条硬性约束。CLONE_THREAD 必须与 CLONE_SIGHAND 同时出现，因为线程组内的信号处置必须一致，否则信号语义无法定义；CLONE_SIGHAND 必须与 CLONE_VM 同时出现，因为共享信号处置意味着共享处理函数指针，而地址只在同一地址空间里有意义；CLONE_NEWPID 不能与 CLONE_THREAD 组合，因为新的 PID 命名空间只能由新进程开创，线程不能成为命名空间里的 1 号进程。

其中最值得琢磨的是第二条。信号处置函数是地址空间里的代码地址，两个不共享地址空间的进程即使把处置表里的函数指针复制成同样的值，那个值在各自空间里指向的也可能是完全不同的代码，因此「共享 sighand」这个要求天然蕴含了「必须共享 mm」。这条约束不是人为的规定，而是语义上的必然。

```c
/* kernel/fork.c 中 copy_process 的约束检查，简化示意 */
if ((clone_flags & CLONE_THREAD) && !(clone_flags & CLONE_SIGHAND))
    return ERR_PTR(-EINVAL);
if ((clone_flags & CLONE_SIGHAND) && !(clone_flags & CLONE_VM))
    return ERR_PTR(-EINVAL);
if ((clone_flags & CLONE_NEWPID) && (clone_flags & CLONE_THREAD))
    return ERR_PTR(-EINVAL);
```

这三条检查把线程组的语义约束写进了内核代码，任何违反约束的组合都会在创建时直接返回 EINVAL，而不是在运行一段时间之后以更隐蔽的方式出错。内核对 flags 的校验还包括 exit_signal 的合法性、CLONE_PARENT 与 CLONE_THREAD 的组合等，这些细节在 clone 的手册页里也有一条对应的错误码说明。

需要明确的是，「线程」并不是某一个标志的名字，而是一组标志组合出来的结果。你可以用 clone(CLONE_VM | SIGCHLD) 创建一个与父进程共享地址空间、却不属于同一个线程组的任务，这种任务在进程树上是子进程，在内存上又与父进程共享，vfork 的早期实现就依赖过类似的语义；反过来，也可以只共享文件表而不共享地址空间。POSIX 线程选择的是前面那串完整的组合，共享地址空间、文件表、信号处置表与 System V 信号量撤销状态，再加入线程组并设置 TLS。

**线程与进程在创建路径上没有分叉，差别只在 clone 的共享清单与线程组归属。** 理解了这一点，你就不会再纠结「内核里的线程对象在哪里」，因为内核根本没有为线程准备一个单独的对象类型，它只准备了 task_struct 与一组可以按位组合的资源共享开关。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["clone 调用进入 copy_process"] --> B["检查 flags 组合约束"]
    B --> C["copy_mm：共享时增加 mm_users 引用计数"]
    B --> D["copy_files 与 copy_fs：共享时增加引用计数"]
    B --> E["copy_sighand 与 copy_signal：加入线程组，共享 signal_struct"]
    B --> F["copy_thread：布置内核栈、寄存器现场与 TLS 基址"]
    C --> G["新 task_struct 处于 TASK_NEW"]
    D --> G
    E --> G
    F --> G
    G --> H["wake_up_new_task：转为 TASK_RUNNING 并入队"]
```

如上图所示，共享资源的标志并不会真的复制一份结构，它们大多只是把引用计数加一；真正为每个线程新分配的是 task_struct 本身、内核栈以及与执行流绑定的寄存器现场。这也是线程创建比进程创建快的原因，省掉的不是 task_struct 的分配，而是页表、文件表、信号表这些大结构的复制。

copy_thread() 负责为这个新任务布置第一次被调度时的现场，它把内核栈上的返回地址设成 ret_from_fork，把用户栈指针设成 clone 传入的 stack 参数，把线程函数的入口地址放进指令指针，再把参数放进对应的寄存器。新任务第一次被调度时并不是从头执行 pthread_create()，而是从内核的 ret_from_fork 路径回到用户态的线程启动函数，再由那个函数去调用用户传入的线程函数。

copy_process() 返回新任务的进程号，父线程在 clone 系统调用里拿到这个值，子线程则在用户态的 clone 包装里得到 0，这与 fork 的返回值约定一致。glibc 的 pthread_create() 在这个约定之外还要做栈与 TCB 的初始化，所以你在用户态看到的是 pthread_create 返回 0 或者错误码，看不到内核里 clone 的返回值。

CLONE_PARENT_SETTID 与 CLONE_CHILD_CLEARTID 不共享任何资源，它们解决的是两个具体的同步问题。CLONE_PARENT_SETTID 让内核在新线程开始运行之前就把线程号写到父线程指定的地址上，避免父线程在 clone 返回之后再写入、而子线程已经抢先访问数据结构造成的竞态。

CLONE_CHILD_CLEARTID 解决的是「线程何时可以安全回收」。它指定一个用户态地址，内核会在该线程退出时把这个地址清零，并对它执行一次 futex 唤醒；`pthread_join()` 正是等待在这个地址上，被唤醒后读到 0，就知道目标线程已经结束，此时回收它的线程描述符与栈才是安全的。

这两个标志合起来构成了一个完整的「创建—等待」协议，而这个协议的关键性质是所有同步点都在用户态内存地址上，内核只负责在正确的时刻写入与唤醒。NPTL 没有引入任何线程句柄一类的内核对象，线程的整个生命周期管理都建立在用户态数据加 futex 唤醒之上，这就是为什么 glibc 里的 pthread_t 是一个用户态地址而不是内核对象引用。

较新的内核还提供了 clone3（Linux 5.3 引入），它把 flags 与各类参数打包成一个结构体，增加了 set_tid、cgroup 等字段。较新的 glibc 会在内核支持时优先使用 clone3，失败时退回 clone，但无论走哪条路径，线程的语义与共享清单都没有变化。

## 线程组、TGID 与信号：一个进程的两种编号

理解了共享清单，再看内核里每个 task_struct 的两个编号字段，线程组的含义就清楚了。`task_struct.pid` 是内核内部的线程号，在线程组内唯一；`task_struct.tgid` 是线程组号，组内所有执行流共享，主线程的 pid 与 tgid 相同，其它线程的 tgid 指向主线程。

用户态的两个函数正好对应这两个编号，getpid() 返回线程组号，也就是 tgid；gettid() 返回当前线程自己的线程号，也就是内核里的 pid。由于历史原因，glibc 长期没有提供 gettid() 的包装，程序需要用 syscall(SYS_gettid) 直接调用系统调用，直到 glibc 2.30 才正式加入这个接口。

```bash
$ cat /proc/812/status | grep -E '^(Pid|Tgid|Threads):'
Pid:	812
Tgid:	812
Threads:	4
$ cat /proc/812/task/814/status | grep -E '^(Pid|Tgid|Threads):'
Pid:	814
Tgid:	812
Threads:	4
```

上面两组输出把两个编号的关系展示得很清楚，主线程 812 的 Pid 与 Tgid 相同，工作线程 814 的 Pid 是 814、Tgid 仍然是 812；两个文件里的 Threads 都是 4，说明 Threads 描述的是整个线程组的规模。需要留意的是，/proc/812/status 的 State 是主线程的状态，工作线程的状态要到 /proc/812/task/814/status 里看。

线程组带来的第一项语义变化是 SIGCHLD 的投放方式，线程退出不再向父进程发送 SIGCHLD。copy_process() 在 CLONE_THREAD 成立时把新任务的 exit_signal 置成 -1，从进程树的角度看，线程不是一个新的子进程，它只是同一个进程多出来的一个执行流，只有线程组的最后一个任务退出时，父进程才会收到进程退出的通知。

第二项变化是 kill() 的作用域，kill(pid, sig) 传入的是线程组号，内核据此找到整个线程组并把信号放进共享待处理队列，再由内核挑选一个没有阻塞该信号的线程来处理。要让信号定向投递给某个线程，必须使用 tgkill(tgid, tid, sig)，glibc 的 pthread_kill() 就是在这个系统调用之上实现的。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["kill tgid 发送进程级信号"] --> B["放入 signal_struct.shared_pending"]
    B --> C["内核挑选一个未阻塞该信号的线程"]
    C --> D["目标线程的 pending 收到信号并唤醒"]
    E["tgkill tgid tid 发送线程级信号"] --> F["放入目标 task_struct.pending"]
    F --> G["只有该线程能处理，其它线程不受影响"]
    H["pthread_kill 调用 tgkill"] --> E
    I["SIGCHLD 不因单个线程退出而发送"] --> J["只有线程组整体退出才通知父进程"]
```

这张图解释了一个常见的错误做法，用 kill(getpid(), SIGUSR1) 给「自己」发信号时，目标其实是整个线程组，内核可能把信号交给任何一个没有阻塞它的线程，而不是调用 kill 的那个线程。程序如果希望某个专门的线程处理信号，应该用 sigwait() 或者 signalfd() 在专用线程里取信号，并让其它线程用 pthread_sigmask() 阻塞这些信号。

```c
/* 启动阶段：所有线程继承阻塞掩码，专用线程再等待信号 */
sigset_t set;
sigemptyset(&set);
sigaddset(&set, SIGTERM);
pthread_sigmask(SIG_BLOCK, &set, NULL);

/* 专用线程循环取信号 */
int sig;
for (;;) {
    if (sigwait(&set, &sig) == 0)
        handle_signal(sig);
}
```

这段代码的关键在于阻塞掩码是逐线程的，新线程会继承创建者的信号掩码，所以主线程在创建任何工作线程之前先把要处理的信号阻塞掉，工作线程就会自动继承这份掩码；只有专用线程解除阻塞并用 sigwait() 把信号取走。SIGKILL 与 SIGSTOP 无法被阻塞，这也是为什么它们总能终止或停止整个线程组。

内核在投递进程级信号时会遍历线程组，寻找一个没有阻塞该信号、并且处于可被信号唤醒状态的线程；如果所有线程都阻塞了这个信号，它就会一直留在 signal_struct 的共享待处理队列里，直到某个线程解除阻塞或者退出。这个机制保证了进程级信号不会因为某个线程恰好阻塞而被丢弃，也解释了 /proc/<pid>/status 里 SigPnd 与 ShdPnd 两个字段的区别。

`pthread_kill()` 与 `kill()` 的差别正在于目标编号，前者接收的是 pthread_t 对应的线程号，内部调用 tgkill(tgid, tid, sig) 把信号放进目标线程的私有待处理队列；后者接收进程号，内核按线程组处理。对已经退出的线程调用 pthread_kill() 会得到 ESRCH，线程号被复用之后还可能打到另一个完全无关的线程，所以多线程程序不应该缓存线程号长期使用。

第三项变化是进程级统计与资源限制以线程组为单位，RLIMIT_*、utime 与 stime 的汇总值、/proc 的进程视图、cgroup 的归属都按线程组来组织。一个线程修改了 nice 值只影响它自己的调度权重，但进程的资源限制、打开的文件表与地址空间是整组共享的，这就是「哪些属性属于进程、哪些属性属于执行流」这条分界线在实践中的投影。

/proc 下的数据也因此有两种口径，需要分清。`/proc/<tgid>/stat` 里的 utime 与 stime 在内核里通过 thread_group_cputime_adjusted() 汇总了线程组内所有线程的 CPU 时间，而 `/proc/<tgid>/task/<tid>/stat` 才是单个线程的数据；`/proc/<tgid>/status` 里的 State 则是该目录对应的那个 task 的状态，对 tgid 目录来说就是主线程的状态。

```bash
$ cat /proc/812/stat | awk '{print "group utime:", $14, "stime:", $15}'
group utime: 128934 stime: 4512
$ cat /proc/812/task/814/stat | awk '{print "thread utime:", $14, "stime:", $15}'
thread utime: 88213 stime: 3021
```

很多资料说 /proc/<pid>/stat 只反映主线程，这个说法在现代内核上并不准确，tgid 目录下的 stat 汇总了整个线程组的 CPU 时间，而 task 目录下的 stat 才是逐线程数据。排查「多线程进程 CPU 高但不知道是谁」时，应该遍历 /proc/<tgid>/task/*/stat 按 utime 与 stime 排序，或者直接用 top -H -p <pid> 看逐线程视图。

信号粒度在线程组上的另一个后果是进程级定时器与 POSIX 定时器的行为，setitimer() 创建的定时器属于整个进程，信号进入共享队列；timer_create() 创建的 POSIX 定时器可以配合 SIGEV_THREAD_ID 把通知定向到某个线程，这是 Linux 对 POSIX 的一个扩展。处理信号的线程如果被阻塞在某个系统调用里，内核会按前面的状态机把它唤醒，让它去处理 pending 里的信号。

在容器与 cgroup 场景里，线程组还决定了资源记账的颗粒度，cgroup v2 默认以线程组为单位迁移与记账，内存控制器始终按进程与线程组统计，不能给同一个进程里的不同线程设置不同的内存上限；CPU 控制器在 threaded 模式下可以把部分线程拆到单独的 cgroup 里，但那属于 cgroup v2 线程模式的特殊用法，日常排障里更常见的仍然是按线程组观察 CPU 配额与节流。容器运行时与调度器对线程组的态度，在 [[云原生/容器运行时与镜像原理/02 资源约束与压力感知——从 Cgroups v1 到 Cgroups v2 统一层级与 PSI|Cgroups 资源限制与压力感知]] 那一篇里有更完整的展开。

线程组还给 fork 与 exec 带来了两个必须记住的规则。多线程进程调用 fork() 时，子进程里只有调用 fork 的那个线程存活，其它线程在子进程里根本不存在，但它们持有的锁、TLS 数据与缓冲区状态却留在了内存镜像里；execve() 则会终止线程组内的其它线程，只保留调用 exec 的执行流并替换整个地址空间。

这两条规则解释了为什么 POSIX 规定 fork 之后子进程只能调用 async-signal-safe 函数，因为子进程是一个「残缺的进程」，它保留了父进程的内存镜像，却丢失了产生这些镜像一致性的其它执行流。多线程程序如果需要创建子进程，更安全的做法是在启动早期、线程创建之前完成 fork，或者用一个专门的单线程 helper 进程来承担创建子进程的职责。

glibc 提供了 pthread_atfork() 让程序在 fork 前后加钩子，prepare 处理函数在 fork 之前由调用线程执行，parent 与 child 处理函数分别在父进程与子进程里执行，通常用它们来加锁与解锁应用自己的互斥锁，避免子进程继承一把已经被其它线程锁住却永远无人解锁的锁。

```c
static void prepare(void) { pthread_mutex_lock(&big_lock); }
static void parent(void)  { pthread_mutex_unlock(&big_lock); }
static void child(void)   { pthread_mutex_unlock(&big_lock); }

/* 注册顺序与 fork 时的执行顺序相反，注册在启动阶段完成 */
pthread_atfork(prepare, parent, child);
```

这段代码只处理了应用自己的锁，glibc 内部的 malloc 锁、stdio 锁与动态链接器锁并不能由应用的钩子完全覆盖，所以 fork 之后在子进程里调用 malloc()、printf() 这类非 async-signal-safe 函数仍然有死锁风险。真正安全的做法是在 fork 之后立刻 execve() 一个新程序，或者只在子进程里调用 write()、_exit() 这类异步信号安全的系统调用。

## pthread 这一层：栈、TLS 与线程生命周期

内核只负责创建 task_struct、共享资源与调度，pthread 库承担了内核不做的那些工作。线程栈的分配与守卫页、线程控制块（Thread Control Block，TCB）与 TLS 的布局、线程的创建与销毁协议、互斥锁与条件变量的实现、线程取消与线程名，这些都是 glibc 里的 NPTL 实现负责的部分。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant U as 用户线程
    participant G as glibc NPTL
    participant K as 内核
    U->>G: pthread_create 传入线程函数与参数
    G->>G: 分配用户栈，设置守卫页
    G->>G: 构造 TCB 与 TLS 块，设置 clear_child_tid 地址
    G->>K: clone 传入共享 flags、栈顶与 TLS 指针
    K->>K: copy_process 共享 mm、files、sighand 并加入线程组
    K->>K: copy_thread 布置寄存器现场与 TLS 基址
    K->>K: wake_up_new_task 把新任务置为 TASK_RUNNING 并入队
    K-->>G: 返回新线程的 TID
    G-->>U: 返回 0，新线程从线程函数开始执行
```

如上图所示，一次 pthread_create 在用户态准备栈、TCB 与 TLS，在内核里只做了任务创建与入队两件事；与 fork 相比，这条路径省掉了页表与文件表的复制，但 task_struct 的分配、内核栈的分配、用户栈的分配与 TLS 的建立一样都没有省。**线程不是免费的调度单位，它只是在资源复制这一步比进程便宜。**

线程栈默认取自进程的 RLIMIT_STACK，也就是你在 shell 里用 ulimit -s 看到的那个值，在 x86-64 上通常是 8MB。这个默认值不是内核的要求，而是 glibc 的选择，pthread_attr_setstacksize() 可以在创建线程时显式指定栈大小；如果 RLIMIT_STACK 被设成 unlimited，glibc 会退回到编译期定义的默认线程栈大小，而不是真的给每个线程无限大的栈。

```c
pthread_attr_t attr;
pthread_attr_init(&attr);
pthread_attr_setstacksize(&attr, 512 * 1024);   /* 512KB */
pthread_create(&tid, &attr, worker, NULL);
```

这段代码把线程栈显式设成 512KB，适合需要开大量线程的网络服务；需要精细控制时，依据应该是线程实际需要多少栈，而不是凭感觉调小。glibc 在线程栈旁边设置了一个 PROT_NONE 的守卫页，栈溢出时会立刻触发 SIGSEGV，而不是悄悄踩坏相邻线程的数据，守卫页的大小可以通过 pthread_attr_setguardsize() 调整。

栈的虚拟地址空间是线程数量的一道隐性上限，一个线程默认预留 8MB 虚拟地址，几千个线程就要预留几十 GB 虚拟地址空间，虽然大部分页面不会被真正提交，但在设置了 RLIMIT_AS 或者开启了地址空间限制的容器里，它仍然会让 pthread_create() 失败并返回 EAGAIN。物理内存的消耗则按实际使用的栈页计算，一个递归很深的线程可能真的用掉几 MB 栈。

每个线程还需要一份独立的线程局部存储（Thread-Local Storage，TLS），实现方式是在 x86-64 上让 `fs` 段基址指向该线程的 TCB，访问 TLS 变量时通过 `fs:offset` 寻址。clone 时通过 CLONE_SETTLS 把新的 TLS 地址交给内核，内核把它保存在 task_struct 的线程现场里，上下文切换时恢复 `fs` 基址，于是线程切换之后 TLS 变量就自动指向了正确的那一份。

glibc 把线程指针与 TLS 放在同一块由线程栈顶端向下生长的区域里，pthread_self() 在 x86-64 上通常只是读取 `%fs:0x10` 处保存的自指针。这个设计解释了为什么 pthread_t 在 glibc 里是一个 unsigned long，因为它本质上就是一个指向 TCB 的地址，pthread_equal() 比较的也是这个地址。

TLS 变量的访问并不是一条固定指令，编译器和链接器会根据变量所在模块选择四种访问模型。可执行文件内部的变量用 Local Exec，一条 `fs` 段偏移就能访问；主程序加载时就确定的共享库变量用 Initial Exec；同一模块内的多个变量可以用 Local Dynamic；而 dlopen 动态加载的库里的 TLS 变量只能用 Global Dynamic，需要调用 __tls_get_addr() 查询偏移，开销明显更高。

对绝大多数程序来说这个开销可以忽略，但在高频访问的日志库或者追踪库的线程本地缓冲区上，dlopen 加载的 TLS 变量每次访问都多一次函数调用，可能成为热点。规避方式是把变量移到主程序里，或者用 `-ftls-model=initial-exec` 显式指定模型，后者的代价是该库不能再被安全地 dlopen。

errno 在 glibc 里也是一个 TLS 变量，因此每个线程都有各自的 errno，一个线程里的系统调用失败不会影响另一个线程的 errno。这是 POSIX 的要求，也是「多线程程序里必须在错误发生的线程里读取 errno」这条规则的由来；你把 errno 保存到别的线程再打印，看到的可能是 0 或者别的错误码。

线程的退出路径与进程类似但更轻，线程函数返回或者调用 pthread_exit() 时，glibc 运行线程清理函数与 TLS 析构函数，然后通过内核的 `CLONE_CHILD_CLEARTID` 机制退出。内核把 clear_child_tid 指向的地址清零，并对它执行一次 futex 唤醒，正在 `pthread_join()` 里等待的线程被唤醒后读到 0，就知道目标线程已经结束，可以安全地回收它的线程描述符与栈。

```c
void *worker(void *arg)
{
    return NULL;   /* 等价于 pthread_exit(NULL)，只结束当前线程 */
}
```

上面这个线程函数返回 NULL 时，结束的只是当前线程而不是整个进程；如果换成调用 exit() 或者 _exit()，glibc 会发出 exit_group 系统调用，整个线程组一起退出。这个区别在多线程程序里非常关键，一个线程里不小心调用了 exit() 会让所有线程一起消失，而 return 或者 pthread_exit() 只会让调用者退出。

pthread_join() 等待的就是 clear_child_tid 地址上的值被清零，等待逻辑完全在用户态与 futex 之间完成，内核只负责在退出时清零并唤醒。如果线程被属性设成 detached，它退出时仍然会清零并唤醒，但没有线程去 join 它，glibc 需要在线程退出路径上自行回收线程描述符与栈，所以 detached 线程与 joinable 线程的栈回收时机并不相同。

```c
static void *worker(void *arg)
{
    pthread_setname_np(pthread_self(), "http-worker");
    int *ret = malloc(sizeof(int));
    *ret = do_work(arg);
    return ret;
}

int main(void)
{
    pthread_t tid;
    void *ret;
    pthread_create(&tid, NULL, worker, NULL);
    pthread_join(tid, &ret);
    printf("result=%d\n", *(int *)ret);
    free(ret);
    return 0;
}
```

这段示例展示了线程生命周期的几个要点，线程函数返回一个指针，pthread_join() 通过第二个参数把这个返回值带回来，线程结束时其栈与 TCB 必须在线程被 join 之后才能安全回收；pthread_setname_np() 给线程命名，名字会进入 comm，方便后续的 top -H 与 perf 定位。如果调用 pthread_detach(tid) 把线程设为 detached，就不能再 join 它，返回值也没有人接收，线程资源由 glibc 在退出路径上自行释放。

pthread_join() 本身是一个阻塞调用，它在 clear_child_tid 指向的地址上做 futex 等待，直到内核把该地址清零并唤醒。一个线程只能被一个线程 join，重复 join 或者 join 一个 detached 线程属于未定义行为，实际代码里应该用线程池或者明确的所有权关系来管理 joinable 线程，避免线程描述符泄漏或者悬挂等待。

pthread_cancel() 是另一个容易踩坑的接口，它分为延迟取消（Deferred Cancellation）与异步取消（Asynchronous Cancellation）两种模式。延迟取消在下一个取消点才生效，程序需要在取消点前后保持资源状态一致；异步取消可能在任何指令处终止线程，几乎无法编写正确的清理逻辑，所以 POSIX 默认使用延迟取消，异步取消只在极少数特殊场景下使用。

现代多线程编程的实践倾向于不用 pthread_cancel，而是用一个「请求退出」的标志位配合条件变量，让线程主动检查标志并自行退出，清理逻辑由线程自己负责。线程取消的问题与信号处理类似，都是「在任意点打断执行流」带来的状态一致性难题，能用协作式退出解决的问题就不应该交给强制取消。

线程名是排查多线程问题的一项低成本投入，pthread_setname_np() 可以给线程设置名字，这个名字会写进 comm 字段，从而出现在 top -H、ps -L 与各种性能工具的线程视图里。需要注意的是 comm 只有 15 个有效字符（TASK_COMM_LEN 为 16，含结尾的 NUL），所以线程名要简洁，前缀保留区分度，例如 http-worker-3 比一句完整的描述更实用。

```bash
$ top -H -p 812
  PID USER      PR  NI  VIRT  RES  SHR S %CPU %MEM  TIME+ COMMAND
  812 www      20   0 1.2g 128m  12m S 12.3  1.6  0:45.21 nginx
  813 www      20   0 1.2g 128m  12m S  0.0  1.6  0:00.03 nginx
  814 www      20   0 1.2g 128m  12m R 87.6  1.6  3:12.44 http-worker-1
```

top -H 会把每个线程当成独立的一行显示，配合线程名与 TID，CPU 热点很快就能定位到具体的工作线程。如果线程没有命名，几十行都叫同一个进程名，排查时只能靠运气或者逐个 attach 调试器。

如果要用脚本定期采集，可以遍历 /proc/<tgid>/task/<tid>/stat，把每个线程的 utime 与 stime 加起来按线程排序。下面这段脚本展示了把线程组汇总值逐线程展开的基本写法，注意 comm 里可能有空格，所以沿用前面剥离最后一个右括号的做法。

```bash
#!/bin/sh
pid=$1
total=0
for t in /proc/$pid/task/*; do
    tid=${t##*/}
    read -r u s < <(sed 's/.*) //' "$t/stat" | awk '{print $12, $13}')
    name=$(cat "$t/comm" 2>/dev/null)
    echo "TID=$tid comm=$name utime=$u stime=$s"
    total=$((total + u + s))
done
echo "thread group total ticks: $total"
```

这段脚本遍历线程组里的每个 task 目录，剥离 stat 的进程名部分后取 utime 与 stime，并把它们累加成线程组总计。输出按 utime 与 stime 排序就能立刻看出哪个线程最热，再结合它的 comm 判断是不是某个工作池的线程，这是排查多线程 CPU 热点最朴素也最可靠的方法之一。

在线程与内核执行流的对应关系上，Linux 的 pthread 采用 1:1 模型，一个用户线程对应一个内核 task_struct，pthread_create() 直接对应一次 clone。与之相对的 N:1 模型把多个用户线程映射到一个内核线程上，切换极快但一个线程阻塞就会阻塞全部，也无法利用多核；M:N 模型把 M 个用户线程映射到 N 个内核线程上，理论上兼顾两者，实现却极其复杂。

M:N 模型最大的难题是阻塞语义无法被用户态调度器控制，设想用户态调度器把 20 个用户线程调度到 4 个内核线程上，其中一个用户线程调用了一个阻塞的系统调用，内核把承载它的内核线程整体挂起，用户态调度器却以为那个内核线程还在跑，继续往上派发任务，最终所有内核线程都被阻塞的系统调用占住。

要解决这个问题，内核必须在用户线程即将阻塞时通知用户态调度器，让调度器把该线程从内核线程上摘下来、换另一个上去。这个机制被称为调度器激活（Scheduler Activations），1991 年由 Anderson 等人提出，设计完整而优雅，但内核与用户态库的深度配合、每次阻塞前通知带来的额外切换、与信号和调试机制的交互难题，让它在工程上难以落地。

1:1 模型在多核普及之后「够用」了，于是成为 Linux 与大多数 Unix 系统的默认选择。它的代价是每个线程都有一份 task_struct 与内核栈，在 x86-64 上内核栈通常是 16KB，加上用户栈的虚拟地址预留与 TCB、TLS 数据，一个线程的固定成本并不低；线程数上万之后，内存与调度开销都会明显上升。

N:1 模型把调度权收回用户态，切换不需要陷入内核，代价是一个用户线程阻塞就会把承载它的内核线程一起挂起，也无法利用多核并行；M:N 模型试图在两者之间取平衡，但阻塞系统调用、信号与调试的语义都会变得复杂。Linux 选择 1:1，本质上是用「每个线程一个内核任务」的固定成本，换来了阻塞隔离与调度语义的简单。

1:1 模型还意味着线程数量会受到三道上限的约束，内核的 /proc/sys/kernel/threads-max 给出全系统的任务上限，RLIMIT_NPROC 限制单个真实用户的进程与线程总数，cgroup 的 pids.max 则限制一个容器内可以创建的任务数量。线程在这个口径里与进程一样都是一个 task，所以「一个连接一个线程」的服务在容器里很容易先撞上 pids.max，而不是先把 CPU 用满。

线程池的大小也因此不能简单照搬核数，CPU 密集型任务把线程数设成核数附近是合理的，I/O 密集型任务的线程大部分时间在睡眠，可以按等待时间与计算时间的比例适当放大；真正决定拐点的是锁竞争、上下文切换与缓存局部性，超过某个规模之后继续加线程反而会让吞吐下降。线程数、栈大小与连接模型需要一起评估，而不是靠一个公式拍脑袋。

**pthread 线程的栈、TLS 与创建退出协议都在用户态完成，内核只提供任务结构与 futex。** 理解这条分工之后，你就能解释为什么线程栈默认大小由 glibc 与 RLIMIT_STACK 决定，为什么 pthread_t 是一个用户态指针，为什么线程退出要靠 clear_child_tid 上的 futex 唤醒而不是某个内核线程句柄。

现代用户态协程与异步运行时走的是第三条路，它们不试图拦截所有阻塞调用，而是要求所有可能阻塞的操作都通过运行时提供的非阻塞接口进行，把「如何知道用户线程即将阻塞」这个难题从内核手里转移到了运行时的编程模型里。[[Golang/Go并发编程/01 Goroutine 与 GMP 调度器|Go 的 GMP 调度器]] 就是这条路线的一个成熟实现，它用 netpoller 把网络 I/O 变成运行时能感知的事件，让少量内核线程承载大量 Goroutine。

## futex：把锁的快速路径留在用户态

pthread_mutex_lock() 是使用频率最高的同步原语之一，如果它的每一次调用都要进入内核，开销会非常可观，因为一次系统调用意味着两次模式切换。绝大多数锁操作的实际情况是没有竞争，一个线程加锁、干活、解锁，期间没有其它线程尝试获取它，这种快速路径如果也要进内核，就是纯粹的浪费。

futex（Fast Userspace Mutex）的全部设计目标，就是让这条无竞争的快速路径完全不进入内核，只在真正需要睡眠或者唤醒时才请求内核介入。它用一个 32 位整数保存锁的状态，加锁时先在用户态做一次原子比较交换，成功就直接返回，失败才调用 futex 系统调用进入内核。

```c
/* futex 互斥锁的简化示意 */
int mutex_lock(atomic_int *lock)
{
    int expected = 0;
    if (atomic_compare_exchange_strong(lock, &expected, 1))
        return 0;                      /* 快速路径：纯用户态原子操作 */
    return futex_wait(lock, 1);        /* 慢速路径：进入内核睡眠 */
}
```

上面这段伪代码把 futex 的分工表达得很清楚，快速路径只做一次原子比较交换，没有任何系统调用；慢速路径把锁的地址与期望值交给内核，由内核负责把线程挂到等待队列上并睡眠。解锁时同理，如果检测到有等待者才调用 FUTEX_WAKE，没有等待者就只是一次普通的原子写。

futex 的两个核心系统调用是 FUTEX_WAIT 与 FUTEX_WAKE，前者在 `*uaddr == val` 时睡眠等待，值不相等则立刻返回 EAGAIN；后者唤醒最多 nr 个在该地址上等待的线程。

```c
/* 若 *uaddr 的值等于 val 则睡眠，否则立刻返回 EAGAIN */
syscall(SYS_futex, uaddr, FUTEX_WAIT, val, NULL, NULL, 0);
/* 唤醒最多 nr 个在 uaddr 上等待的线程 */
syscall(SYS_futex, uaddr, FUTEX_WAKE, nr, NULL, NULL, 0);
```

FUTEX_WAIT 的第三个参数 val 是这套设计的关键，它让内核在真正睡眠之前再检查一次用户态内存里的值。如果值已经变了，说明在用户态判断与进入内核之间，另一个线程已经释放了锁或者修改了条件，内核就直接返回 EAGAIN 而不会让线程睡下去。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant A as 线程 A 等待者
    participant M as 用户态内存
    participant B as 线程 B 唤醒者
    participant K as 内核 futex 哈希桶
    A->>M: 读取锁值等于 1，决定调用 FUTEX_WAIT
    B->>M: 写入 0 并调用 FUTEX_WAKE
    B->>K: 加桶锁唤醒等待者，此时 A 尚未入队
    B-->>B: 没有找到等待者，返回 0
    A->>K: 加桶锁，检查用户态值等于 0，不等于期望值 1
    K-->>A: 返回 EAGAIN，不睡眠
    Note over A: A 重新检查条件，发现锁已可用，直接获取
```

上面这个时序图展示的是最容易丢失唤醒的场景，线程 B 先写入 0 并调用 FUTEX_WAKE，此时线程 A 还没有进入内核；等 A 进入内核时，内核在桶锁保护下重新读取用户态的值，发现它已经不是 1，于是返回 EAGAIN。检查用户态值与把线程挂入等待队列这两个动作在同一把桶锁的保护下完成，因此不存在「检查之后、入睡之前」的窗口。

如果没有 val 这个参数，线程 A 就会在这个序列里永久睡下去，这是一次教科书式的丢失唤醒。把「检查条件」从用户态搬进内核临界区，就是 FUTEX_WAIT 全部的精髓，也是它比单纯的睡眠系统调用更适合做同步原语的原因。

内核里的 futex 并不是一个全局队列，而是按地址哈希到一组哈希桶上，每个桶有自己的自旋锁与等待队列。进程私有的 futex 使用 FUTEX_PRIVATE_FLAG，哈希键只用地址；进程间共享的 futex 需要把地址映射到共享的 inode 与偏移上，供不同进程找到同一个桶，glibc 的普通互斥锁默认使用私有 futex，跨进程的 pshared 锁才使用共享形式。

FUTEX_WAKE 的 nr 参数对应「唤醒几个」的选择，互斥锁通常传 1，条件变量的 broadcast 传 INT_MAX，把所有等待者都叫醒重新评估条件。唤醒过多会造成惊群，唤醒过少会让本可推进的任务继续等待，条件变量场景下还经常配合 FUTEX_CMP_REQUEUE 把等待者从条件变量的队列整体搬到互斥锁的队列上，避免所有等待者同时醒来抢锁。

futex 还提供了用于健壮锁（Robust Futex）的扩展，线程可以通过 set_robust_list() 登记一份锁列表，线程异常退出时内核遍历这份列表，把仍然被该线程持有的 futex 标记上 FUTEX_OWNER_DIED 并唤醒等待者。这样等待者就能知道锁的持有者已经死了，而不是永远等一把不会释放的锁，glibc 的 PTHREAD_MUTEX_ROBUST 就是基于这套机制实现的。

```c
pthread_mutexattr_t attr;
pthread_mutexattr_init(&attr);
pthread_mutexattr_setrobust(&attr, PTHREAD_MUTEX_ROBUST);
pthread_mutex_init(&mutex, &attr);

int rc = pthread_mutex_lock(&mutex);
if (rc == EOWNERDEAD) {
    /* 持有者在临界区里死掉了，先修复共享状态的一致性 */
    repair_state();
    pthread_mutex_consistent(&mutex);
}
```

这段代码展示了健壮互斥锁的使用方式，普通 mutex 的持有者崩溃之后，等待者会永远等在一把不会释放的锁上；健壮 mutex 的等待者会收到 EOWNERDEAD，程序有机会检查临界区里的共享状态是否一致，修复之后再调用 pthread_mutex_consistent() 把锁标记为一致。如果程序没有调用 pthread_mutex_consistent() 就解锁，下一个等待者会收到 ENOTRECOVERABLE，锁会进入不可恢复状态。

优先级继承 futex（PI Futex）则用于解决优先级反转，低优先级线程持锁、高优先级线程等锁时，内核把低优先级线程的优先级临时提升到等待者的优先级，让它尽快执行完临界区并释放锁。它对应 FUTEX_LOCK_PI、FUTEX_UNLOCK_PI 与 FUTEX_CMP_REQUEUE_PI 等操作，glibc 的 PTHREAD_PRIO_INHERIT 互斥锁在实现上依赖内核的 rt_mutex 与 PI futex 支持。

PI futex 的代价是内核需要维护等待者与被等待者之间的优先级链，加锁与解锁路径都可能需要调整多个任务的优先级，所以它只在实时程序或者明确配置了优先级继承的互斥锁上启用。普通应用默认的互斥锁不会走 PI 路径，遇到优先级反转时需要检查锁的类型与调度策略，而不是指望内核自动提升优先级。

**futex 把锁的竞争判断留在用户态，只在睡眠与唤醒时才进入内核。** 这句话解释了 futex 的性能特征，也解释了它的复杂度来源：用户态可以任意读写那个 32 位整数，内核必须假设所有值都可能出现，并在等待与唤醒的每个边界上处理竞态。

**FUTEX_WAIT 的期望值参数把条件检查放进内核临界区，这就是它避免丢失唤醒的根本原因。** 如果没有这个参数，用户态的检查与内核的入队之间就会留下一个无法消除的窗口，而这个窗口正是所有并发睡眠协议最容易出错的地方。

futex 的复杂度一直伴随着争议，它把锁的状态判断与等待队列维护留给用户态，用户态可以做出内核无法预期的操作序列，内核必须对各种边缘情况做出合理响应；同时 futex 操作的是用户提供的地址，内核必须严格校验地址的对齐、可写性与跨页访问，历史上也出现过不少相关的安全修复。

尽管有这些争议，futex 的设计思路被广泛认可，把不需要内核的事留在用户态，只在真正需要时向下求助。它在 2002 年进入内核（Linux 2.5.7），此后长期是 glibc 线程同步的基石；较新的内核在 5.16 引入了 futex_waitv，允许一次等待多个 futex，为 Wine 等兼容层提供了更高效的实现，futex2 的其余扩展仍在推进。

futex 的性能特征可以用两条路径来概括，无竞争时加锁与解锁就是两次用户态原子操作，量级在几十纳秒；有竞争时快速路径失败，线程进入内核睡眠并在解锁时被唤醒，代价变成一次系统调用加一次调度切换，量级在微秒。锁竞争严重的程序，CPU 时间有很大一部分会消耗在 futex 的等待与唤醒上。

**锁竞争的真实成本不在加锁指令，而在每一次进入内核的睡眠与唤醒。** 这也解释了为什么减少临界区长度、降低锁粒度、把热路径改成无锁或者 per-CPU 结构，往往比换一台更快的 CPU 更能改善多线程程序的吞吐。

```bash
$ strace -f -e trace=futex -p 812
futex(0x7f0b4c0019a0, FUTEX_WAIT_PRIVATE, 2, NULL) = 0
futex(0x7f0b4c0019a0, FUTEX_WAKE_PRIVATE, 1) = 1
```

这段 strace 输出把 futex 的两条路径直接摆在了眼前，FUTEX_WAIT_PRIVATE 表示线程在等待一把进程私有的锁，FUTEX_WAKE_PRIVATE 表示另一个线程释放锁后唤醒了一个等待者。频繁看到 WAIT 与 WAKE 的系统调用，通常说明锁竞争已经不轻，接下来就该结合 perf 或者 off-CPU 分析看等待栈，定位是哪把锁、哪个临界区太长。

观测 futex 竞争还可以用 tracepoint 与 eBPF 工具，syscalls 下的 futex 进入与退出事件能统计调用次数与等待时间，off-CPU 分析能按调用栈聚合锁等待，perf lock 也能给出锁的竞争与等待延迟分布。这些工具与 /proc 的上下文切换计数互为补充，前者回答「哪把锁」，后者回答「线程是不是在频繁睡眠」，相关的观测方法我在 [[Linux/进程与调度/11 内核同步与锁——原子操作、自旋锁、futex 与 RCU|内核同步与锁]] 那一篇里还会从锁的实现角度再展开。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 线程模型的来龙去脉，从「Linux 没有真正的线程」这句流行语的准确边界，一直追到 clone 的 flags、线程组、TGID、pthread 与 futex 这些具体机制。我们先澄清了内核里只有 task_struct、没有独立线程对象这一事实，也看到了 NPTL 如何用线程组与共享资源在用户态补齐了 POSIX 线程语义；随后我们回到 LinuxThreads 的七年历史，理解了用进程模拟线程为什么会在 getpid、信号、SIGCHLD 与进程级资源上出现无法修补的错位。

接着我们拆开了 clone 的共享清单，看到 CLONE_VM、CLONE_FILES、CLONE_SIGHAND 与 CLONE_THREAD 怎样把一组 task_struct 绑成线程组，也看到了 CLONE_PARENT_SETTID 与 CLONE_CHILD_CLEARTID 如何与 futex 配合完成创建与回收协议；在线程组那一节里，我们分清了 pid 与 tgid、kill 与 tgkill、/proc 的汇总口径与逐线程口径，也看到了 pthread 库负责的栈、守卫页、TLS 与 TCB。最后我们回到 1:1 模型的取舍，理解了调度器激活为什么没能流行，以及现代用户态协程为什么选择用非阻塞运行时绕开阻塞系统调用的难题。

**Linux 的线程不是内核里的一种新对象，而是共享资源的 task_struct 加线程组、信号粒度与 futex 协议共同构成的一套用户态语义。** 理解这一点之后，「线程更轻」这句话就有了准确的边界：轻的是不需要复制地址空间与文件表，不轻的是每个线程仍然有完整的 task_struct、内核栈、用户栈与 TLS；当你需要几十万并发执行流时，1:1 线程会撞上内存与调度的墙，这正是协程与异步运行时存在的原因。

在下一篇文章中，我们会回到调度本身，沿着 [[Linux/进程与调度/08 调度器演进——从 O(n)、O(1) 到 CFS 与 EEVDF|调度器演进]] 的脉络，看这些可被调度的 task_struct 如何在 CFS 的虚拟运行时与 EEVDF 的截止时间里被分配 CPU；如果你对线程创建的内核路径还有疑问，可以回看 [[Linux/进程与调度/03 进程的诞生——fork 的内核之旅|fork 的内核之旅]]，把 copy_process 的共享清单与 fork 的复制路径对照着读。

## 参考资料

1. Linux Kernel 源码，`kernel/fork.c`、`kernel/exit.c`、`kernel/signal.c`、`kernel/futex/`、`fs/proc/array.c`、`include/linux/sched.h`: https://github.com/torvalds/linux
2. Ulrich Drepper, *TLS and NPTL: Native POSIX Thread Library for Linux*, 2003: https://www.akkadia.org/drepper/nptl-design.pdf
3. Xavier Leroy, *LinuxThreads* 实现说明与已知限制, 1996: https://pauillac.inria.fr/~xleroy/linuxthreads/
4. T. E. Anderson, et al., *Scheduler Activations: Effective Kernel Support for the User-Level Management of Parallelism*, SOSP 1991.
5. Michael Kerrisk, *The Linux Programming Interface*, Chapters 29-33, No Starch Press, 2010.
6. David R. Butenhof, *Programming with POSIX Threads*, Chapters 1-2, Addison-Wesley, 1997.
7. `clone(2)`、`clone3(2)`、`gettid(2)`、`tgkill(2)`、`futex(2)`、`pthreads(7)` manual pages: https://www.kernel.org/doc/man-pages/
8. Linux Kernel 文档，*Futex* 与 *Scheduler* 相关章节: https://docs.kernel.org/
