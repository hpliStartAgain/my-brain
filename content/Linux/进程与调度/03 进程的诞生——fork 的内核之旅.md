---
title: "03 进程的诞生——fork 的内核之旅"
date: 2026-12-21
tags: [Linux, 内核, 并发编程, 运维]
keywords: [fork, vfork, clone, clone3, copy_process, kernel_clone, Copy-on-Write, COW, do_wp_page, posix_spawn, RLIMIT_NPROC, CLONE_VFORK, CLONE_INTO_CGROUP, pidfd]
aliases: [fork 内核实现, Linux fork 原理, Copy-on-Write 原理, clone 系统调用, 进程创建]
---

# 03 进程的诞生——fork 的内核之旅

**摘要：**

在上一篇文章里，我们把 `task_struct` 的字段、共享边界与生命周期拆了一遍，但还没有回答一个更前置的问题：这本账最初是怎么被造出来的。今天这篇文章沿着一次 `fork()` 从用户态进入内核、再带着一个新进程返回的路径展开，先解释 Unix 为什么把进程创建设计成「复制当前进程」而不是「按路径启动程序」，再看 glibc、系统调用入口与 `kernel_clone()` 如何把 `fork`、`vfork`、`clone` 与 `clone3` 收拢到同一条主线上；随后把 `copy_process()` 拆成检查资格、复制资源、调度收尾三个阶段，逐项说明 `dup_task_struct()`、`copy_mm()`、`copy_thread()` 与失败回滚各自做了什么；接着深入写时复制，解释页表只读、缺页异常、引用计数与 `MADV_DONTFORK` 如何配合，并交代它在页表规模、TLB 与内存记账上的真实代价；最后梳理 fork 炸弹、多线程 `fork`、文件描述符与信号继承这些陷阱，以及 `vfork()`、`posix_spawn()` 与 `clone3()` 三条替代路线的取舍。读完之后，你应当能判断一次进程创建该走哪条路径，以及它在页表、锁与配额上要付出什么代价。

## 复制而非创建：fork 为什么是一个三态返回值的接口

在 [[Linux/进程与调度/02 进程描述符 task_struct 深度拆解|上一篇文章]] 中，我为你详细讲解了 `task_struct` 的字段分组与生命周期，也留下了一个问题没有正面回答：内核里的那个结构体，最初是从哪里来的。在 [[Linux/进程与调度/01 进程的本质——从程序到进程，操作系统在背后做了什么|第一篇]] 里，我们已经沿着 `./hello` 走完了 `fork()`、`execve()` 与 `wait4()` 的完整链路，这里不再重复整条旅程，而是把镜头对准 `fork()` 在内核里的实现细节。

如果让今天的人重新设计进程创建接口，多数人的直觉会是一个类似 `CreateProcess(command, args)` 的调用，给定可执行文件路径与参数，返回一个新进程的句柄，Windows 的 `CreateProcess()` 正是这个形态，它把创建进程与装载程序合并成了一个步骤。

Unix 给出的答案恰好相反：`fork()` 不带任何参数，它做的事情只有一件，就是把调用者完整复制一份，父子两个进程从同一个位置继续执行，只是返回值不同；要让子进程变成另一个程序，还得由它自己再调用一次 `execve()`。

**Unix 把「创建进程」拆成了复制与变身两步，这个拆法既是它表达力的来源，也是它全部代价的来源。** 在 1970 年代的机器上，进程往往是单线程的，内存以几十 KB 计，复制一份进程的代价尚可接受，而分时系统里最常见的操作就是「再开一个 shell」，一个无参数、语义极简的复制调用正好覆盖了这个场景。

更关键的是，`fork()` 提供的不只是「再开一个进程」，而是「让父进程继续运行，同时让子进程在变身之前拥有一段可以自由修改自己上下文的窗口」，shell 的管道 `a | b` 就是靠这段窗口把子进程的标准输出接到管道写端、把另一个子进程的标准输入接到读端，然后再分别 `execve()`。

管道、重定向、作业控制、`system()`、`popen()` 以及守护进程的两次 `fork`，全部建立在这段窗口上；如果内核只提供 `CreateProcess(command, args)` 这种一步到位的接口，那么「运行 b 但把它的 stdout 接到管道」「fork 之后先 `setuid()` 再执行 shell」这些需求都得变成新的参数或者新的系统调用。

反过来说，如果系统里没有 `fork()`，守护进程那种「先脱离控制终端、再切换目录、再重定向标准输入输出」的经典写法，就只能由内核提供专门的脱壳接口；`fork()` 把「准备上下文」这件事交给了用户态，代价是把「复制整个地址空间」变成了进程创建的默认行为。

绝大多数场景下，被复制出来的副本马上就要 `execve()`，刚复制的东西会被整个扔掉，这笔账在内存以 GB 计的现代服务上尤其不划算；写时复制（Copy-on-Write，COW）正是为了把数据复制的账单抹掉，而 `posix_spawn()` 则是在接口层面承认「创建即装载」这个用法值得一条更短的路径。

先看用户态的接口形态，`fork()` 的返回值有三个分支，这是它区别于绝大多数系统调用的地方。

```c
pid_t pid = fork();
if (pid < 0) {
    perror("fork");              /* 失败：errno 里通常是 EAGAIN 或 ENOMEM */
} else if (pid == 0) {
    /* 子进程：返回值 0，通常在这里准备上下文然后 execve */
    execve("/bin/true", argv, envp);
    _exit(127);                  /* execve 失败只能用 _exit，不能 exit */
} else {
    /* 父进程：返回值是子进程的 PID */
}
```

上面的三段代码写在同一个函数体里，却分别在两个不同的地址空间里执行，子进程分支在 `execve()` 失败之后必须调用 `_exit()` 而不是 `exit()`，因为 `exit()` 会冲刷从父进程继承来的 `stdio` 缓冲区并执行 `atexit()` 注册的回调，在多线程进程里这些缓冲区可能正被父进程的其他线程使用，重复冲刷会让日志出现两遍，甚至触发死锁。

这个三态返回值还给代码组织带来一个长期困扰：局部变量在父子进程里各有各的副本，文件描述符与锁的状态在 `fork()` 之后却是共享或者悬空的，同一个函数里同时写着父进程逻辑与子进程逻辑，两条路径上的资源所有权必须靠约定来维持。

`fork()` 返回之后，父子进程谁先运行并没有保证，`wake_up_new_task()` 只是把子进程放进运行队列，调度器何时挑中它取决于当时的负载、CPU 亲和性与是否有更高优先级的任务；在单核上父子顺序通常取决于调度细节，在多核上两者可能真正并行。

这个不确定性会带来输出交错、依赖关系的竞态，以及 `wait` 时机上的差异，父进程如果不加同步就假设子进程已经完成初始化，就会遇到随机失败；正确的做法是用管道、`pidfd` 或信号做显式同步，而 `CLONE_VFORK` 是唯一一个明确挂起父进程、直到子进程 `execve()` 或退出才放行的例外。

把 glibc 与内核之间的边界拉出来看，`fork()` 在用户态并不是一个直通内核的独立调用，glibc 的 `fork()` 最终会落到 `clone` 系统调用上，传入 `SIGCHLD` 与若干用于线程 tid 管理的标志，而 `child_stack` 传 `NULL`。

```bash
$ strace -f -e trace=clone,execve sh -c 'sleep 1'
clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|CLONE_CHILD_SETTID|SIGCHLD, ...) = 5312
[pid  5312] execve("/usr/bin/sleep", ["sleep", "1"], 0x7ffc8b3e6a10) = 0

$ strace -f -e trace=clone -p 12345
clone(child_stack=0x7f8a2c000000, flags=CLONE_VM|CLONE_FS|CLONE_FILES|CLONE_SIGHAND|CLONE_THREAD|CLONE_SYSVSEM|CLONE_SETTLS|CLONE_PARENT_SETTID|CLONE_CHILD_CLEARTID, ...) = 12346
```

第一段里 `child_stack=NULL` 且退出信号是 `SIGCHLD`，说明这是一个 `fork()` 形态的子进程，它随后调用 `execve()` 换成 `sleep`；第二段里 `child_stack` 指向新栈，标志里出现了 `CLONE_VM`、`CLONE_FILES`、`CLONE_SIGHAND` 与 `CLONE_THREAD`，这正是 `pthread_create()` 创建线程时的典型形态，两行输出把 `fork` 与线程的差别摆在了系统调用边界上。

虽然 x86-64 的系统调用表里仍然保留了 `fork` 与 `vfork` 的历史入口，但现代用户库更愿意统一走 `clone` 这条路径，因为 `clone` 的参数已经能表达从「完全独立」到「几乎全共享」的全部组合，内核也只需要维护一套创建逻辑。

把这套两步式创建放到 shell 管道的场景里，`fork()` 与 `execve()` 的分工就更直观了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    SH["shell 进程"] -->|"pipe() 建管道"| PIPE["管道读写两端"]
    SH -->|"fork()"| A["子进程 A"]
    SH -->|"fork()"| B["子进程 B"]
    A -->|"dup2 把 stdout 接到写端"| A2["execve(左命令)"]
    B -->|"dup2 把 stdin 接到读端"| B2["execve(右命令)"]
    SH -->|"waitpid 等待两个子进程"| DONE["回收退出状态"]

    classDef shell fill:#ff79c6,stroke:#ff79c6,color:#282a36
    classDef child fill:#ffb86c,stroke:#ffb86c,color:#282a36
    classDef final fill:#50fa7b,stroke:#50fa7b,color:#282a36
    class SH,PIPE shell
    class A,B,A2,B2 child
    class DONE final
```

图 1 shell 管道的两段式创建。如上图所示，管道在 `fork()` 之前就已经建好，两个子进程在被复制出来之后、调用 `execve()` 之前各自完成 `dup2()` 与 `close()`，把标准输入输出换成管道两端，这正是「先复制、再改上下文、最后变身」这一模型最能发挥作用的场景。

## 从系统调用入口到 kernel_clone：返回两次之前发生了什么

用户态的 `clone` 指令在 x86-64 上是一条 `syscall` 指令，进入内核后落在 `entry_SYSCALL_64`，内核把用户态寄存器保存进当前进程内核栈上的 `pt_regs`，再通过系统调用表分派到 `__x64_sys_clone()`，由它把寄存器里的参数整理成内核里的 `kernel_clone_args`。

这一步留下的 `pt_regs` 是理解 `fork()` 语义的关键，它保存的是父进程此刻的用户态寄存器现场，包括指令指针 `ip` 与栈指针 `sp`；子进程被创建之后，它的内核栈上也会有一份 `pt_regs` 的副本，内容与父进程几乎相同，这就是为什么两个进程会从同一个位置继续执行，差异只在返回值寄存器上。

```c
/* include/linux/sched/task.h，节选简化 */
struct kernel_clone_args {
    u64 flags;                 /* CLONE_* 标志与退出信号 */
    int __user *pidfd;         /* CLONE_PIDFD 时写回 pidfd */
    int __user *child_tid;     /* 子进程 tid 地址 */
    int __user *parent_tid;    /* 父进程 tid 地址 */
    unsigned long exit_signal; /* 子进程退出时发给父进程的信号 */
    unsigned long stack;       /* 子进程用户栈，fork 时为 0 */
    unsigned long stack_size;
    unsigned long tls;         /* CLONE_SETTLS 的线程局部存储 */
    pid_t *set_tid;            /* clone3 指定 PID 的数组 */
    size_t set_tid_size;
    int cgroup;                /* CLONE_INTO_CGROUP 传入的 cgroup fd */
};
```

`kernel_clone_args` 把原先散落在 `do_fork`、`clone` 与 `vfork` 各自函数签名里的十几个参数收进了一个结构体，这个改动发生在 5.10，`do_fork()` 也在同一次重构里改名为 `kernel_clone()`，四条入口从此变成了同一段代码的四组参数。

参数结构体的价值不只是整洁，它可以通过追加字段向前兼容，而不必修改函数签名或者复用某个整数的位来表示新选项；`clone3` 面向用户态的 `struct clone_args` 还额外带了一个 `size` 字段，让内核能识别用户态传下来的结构体版本，后续新增的选项可以继续往后排。

`kernel_clone()` 的主线可以压缩成三步：先调用 `copy_process()` 造出一个尚未入队的新任务，再做一些 `CLONE_PARENT_SETTID`、`CLONE_VFORK` 相关的收尾，最后用 `wake_up_new_task()` 把它放进运行队列并返回子进程的 PID。

```c
/* kernel/fork.c，大幅简化，仅保留主干 */
pid_t kernel_clone(struct kernel_clone_args *args)
{
    struct task_struct *p;
    struct pid *pid;
    int nr;

    p = copy_process(args);
    if (IS_ERR(p))
        return PTR_ERR(p);

    pid = get_task_pid(p, PIDTYPE_PID);
    nr = pid_vnr(pid);
    wake_up_new_task(p);              /* 入队，此后可被调度 */
    if (args->flags & CLONE_VFORK)
        wait_for_vfork_done(p, &vfork); /* vfork 父进程在此挂起 */
    put_pid(pid);
    return nr;
}
```

上面这段代码里，`copy_process()` 的返回值可能是 `ERR_PTR(-ENOMEM)` 或 `ERR_PTR(-EAGAIN)`，`kernel_clone()` 只负责把它翻译成负的错误码返回给父进程；`wake_up_new_task()` 之后新任务就能被调度，而带 `CLONE_VFORK` 的调用会在 `wait_for_vfork_done()` 上睡眠，直到子进程调用 `execve()` 或者退出。

有一个容易误解的地方是「子进程从 `kernel_clone()` 返回 0」，实际上子进程根本不走 `kernel_clone()` 的返回路径，它从 `copy_process()` 之后由 `copy_thread()` 布置好的初始栈帧出发，经由 `ret_from_fork` 回到用户态，`pt_regs` 里的返回寄存器被提前置为 0，于是它在用户态看到的 `fork()` 返回值就是 0。

`wake_up_new_task()` 里还有一个与性能有关的细节：它会根据 `CLONE_VFORK` 之外的标志决定是否尝试抢占当前 CPU，`/proc/sys/kernel/sched_child_runs_first` 置为 1 时，同一个 CPU 上的父进程会在子进程入队后主动让出 CPU，让子进程尽快开始执行；这个开关默认是 0，因为让父进程继续跑完手头的工作往往比立刻切换更划算，尤其是子进程紧接着就要 `execve()` 的场景。父子谁先运行的问题本质上由调度器决定，`wake_up_new_task()` 在入队之后会调用 `check_preempt_curr(rq, p, WF_FORK)` 让当前任务与新任务比较优先级，新任务是否立刻抢占取决于调度类与 `sched_child_runs_first` 的组合；调度器如何在公平与延迟之间取舍，我在 [[Linux/进程与调度/08 调度器演进——从 O(n)、O(1) 到 CFS 与 EEVDF|调度器演进]] 那一篇里会完整展开。

## copy_process 的三阶段：先查资格，再复制资源，最后交给调度器

`copy_process()` 是整条路径上最长的一个函数，在 6.x 内核里有几百行，按逻辑职责可以分成检查资格、复制资源、调度收尾三个阶段，源码里这三段是交错出现的，但它们的先后关系很清晰。

**`fork()` 在内核里的第一件事不是复制内存，而是复制一份 `task_struct` 与一条内核栈。** `copy_process()` 先完成 `flags` 组合与权限的前置校验，随后调用 `dup_task_struct()` 从 slab 缓存里分配新对象与内核栈，再把父进程的结构体整块复制过来，接着才进入配额检查与资源复制，因为后面所有的 `copy_*()` 都需要一个可以挂载资源的任务对象。

第一阶段要处理的是「这个新任务有没有资格被创建」，标志位的组合约束看似零碎，每一条背后都有具体的语义原因：`CLONE_THREAD` 必须与 `CLONE_SIGHAND` 同时出现，线程组内必须共享信号处置表；`CLONE_SIGHAND` 又必须与 `CLONE_VM` 同时出现，共享处置表意味着共享内存视图；`CLONE_NEWPID` 不能与 `CLONE_THREAD` 组合，否则线程组会横跨两个 PID 命名空间。`CLONE_NEWUSER` 还与 `CLONE_FS` 互斥，因为共享文件系统上下文会绕过用户命名空间对文件权限的隔离；`exit_signal` 必须是一个合法的信号编号或者 0，非法值会让 `copy_process()` 直接返回 `EINVAL`。

配额检查里最重要的是 `RLIMIT_NPROC`，它限制某个真实 UID 名下的进程与线程总数，超过限制时 `fork()` 返回 `EAGAIN`；这项检查按真实 UID 而不是按进程统计，所以同一个用户启动的多个服务会共用同一个额度，容器场景里还需要结合 cgroup 的 `pids.max` 与用户命名空间的计数一起看。

`copy_process()` 还会检查调用者是否有权创建带有指定命名空间或凭证的子进程，LSM 钩子与 ptrace 权限检查都在这一段介入；有些检查需要拿到新 `task_struct` 的凭证与命名空间状态，所以它们发生在 `dup_task_struct()` 与 `copy_creds()` 之后，而不是在函数入口处一次做完。

凭证的复制由 `copy_creds()` 完成，它通常只是给父进程的 `cred` 增加一次引用计数，让父子进程在读取权限时共享同一份不可变凭证；但在 `CLONE_NEWUSER` 或者调用者正处于 `override_creds()` 临时凭证状态时，它会复制出一份新的 `struct cred`，这也是线程组内所有线程天然共享凭证的数据结构基础。

第二阶段是逐项复制或共享资源，每一项都对应一个 `copy_*()` 函数，并且都受某个 `CLONE_*` 标志控制。

| 资源 | 关键函数 | 共享标志 | 未设置标志时的行为 |
| :--- | :--- | :--- | :--- |
| `task_struct` 与内核栈 | `dup_task_struct()` | 无 | 总是复制结构体并分配新内核栈 |
| 凭证 | `copy_creds()` | `CLONE_NEWUSER` 等 | 增加引用计数，特殊场景复制一份 |
| 文件表 | `copy_files()` | `CLONE_FILES` | 复制 fdtable，共享 `struct file` |
| 文件系统上下文 | `copy_fs()` | `CLONE_FS` | 复制 root、pwd 与 umask |
| 信号处置表 | `copy_sighand()` | `CLONE_SIGHAND` | 复制 `action` 表 |
| 信号结构 | `copy_signal()` | `CLONE_THREAD` | 新建线程组账本并初始化 `RLIMIT` |
| 地址空间 | `copy_mm()` | `CLONE_VM` | `dup_mm()` 复制页表并置写时复制 |
| 命名空间 | `copy_namespaces()` | 各 `CLONE_NEW*` | 共享父进程的 `nsproxy` |
| IO 上下文 | `copy_io()` | `CLONE_IO` | 共享或新建 `io_context` |
| 初始线程现场 | `copy_thread()` | 无 | 总是布置新内核栈帧 |

这张表是理解 `fork()`、`pthread_create()` 与容器创建差异的钥匙：它们的差别不在于走了不同的代码路径，而在于同一段 `copy_process()` 在这张表上选了不同的列；`fork()` 只传 `SIGCHLD`，所以除了 `task_struct` 与初始栈帧之外几乎全部资源都是新复制的一份，而 `pthread_create()` 传上 `CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD`，于是只剩寄存器现场与内核栈是线程私有的。

地址空间的复制值得单独展开：对不带 `CLONE_VM` 的 `fork()`，`copy_mm()` 调用 `dup_mm()`，后半段会进入 `dup_mmap()` 与 `copy_page_range()` 为子进程复制页表并把父子双方的可写页表项改成只读，整个过程中没有一个用户数据页被复制，这就是写时复制的全部秘密，下一篇的机制细节马上会展开。

信号结构的复制逻辑与地址空间类似：不带 `CLONE_THREAD` 时，`copy_signal()` 新建一份 `signal_struct`，把父进程的 `RLIMIT` 与信号统计初始化进去；带 `CLONE_THREAD` 时则共享父进程的 `signal_struct` 与 `sighand_struct`，这也是为什么线程组内一个线程调用 `sigaction()` 会影响整个进程。

命名空间的复制由 `copy_namespaces()` 负责，只有设置了任意 `CLONE_NEW*` 标志时才会组装新的 `nsproxy`，否则只是给父进程的 `nsproxy` 增加引用计数；带 `CLONE_NEWPID` 创建的子进程会进入一个新的 PID 命名空间，在一个容器场景里，新命名空间的第一个进程由此成为容器里的 PID 1。

第三阶段是编号分配与调度收尾，新任务此时已经有了资源，但还没有资格参与 CPU 竞争。

`copy_thread()` 在资源复制的末尾布置新任务的内核栈帧，让它在第一次被调度时「看起来像是刚从 `schedule()` 返回」：对 `fork()` 而言，这段初始栈帧里保存着父进程的 `pt_regs`，返回寄存器 `ax` 被置为 0，于是子进程回到用户态后看到 `fork()` 返回 0；对内核线程而言，初始帧让 `ret_from_fork` 跳进 `kthread()` 入口；对带新栈的线程而言，栈指针被替换成参数指定的用户栈。

`alloc_pid()` 在当前 `pid_ns_for_children` 指向的命名空间里分配 PID，并把新任务的 `pid` 与 `tgid` 设置好，带 `CLONE_THREAD` 的任务共享调用者的 `tgid`，不带则 `tgid` 等于自己的 `pid`；它还会把新 PID 挂进目标命名空间的 IDR 与每一层祖先命名空间的 `struct pid` 结构里，所以同一个进程在不同层级的 PID 命名空间中会有不同的号码，而 `clone3()` 的 `set_tid` 允许调用者在嵌套命名空间里指定这些号码。

`sched_fork()` 把新任务的 `__state` 设为 `TASK_NEW`，初始化它的调度实体并决定它先从哪个 CPU 开始，CFS 会把新任务的 `vruntime` 放在当前运行队列最小虚拟时间附近，而不是直接继承父进程的旧值，避免新进程一上来就抢占一切或者被长期饿死。

收尾阶段还包括 `cgroup_can_fork()` 与 `cgroup_post_fork()`，它们把新进程挂进父进程所在的 cgroup；5.7 引入的 `CLONE_INTO_CGROUP` 让调用者在创建时直接传入一个目标 cgroup 的 fd，把「先创建、再写 `cgroup.procs`」这两步合成了一个原子动作，避免新进程在错误的 cgroup 下短暂运行并占用不该占用的配额。最后 `wake_up_new_task()` 把状态改成 `TASK_RUNNING` 并入队，从这一刻起新进程才真正参与调度竞争。

```c
/* kernel/fork.c，示意：copy_process() 主干与失败回滚 */
static struct task_struct *copy_process(struct kernel_clone_args *args)
{
    struct task_struct *p;
    int retval;

    /* flags 组合与权限在此之前已经完成前置校验 */
    p = dup_task_struct(current, NUMA_NO_NODE);
    if (!p)
        return ERR_PTR(-ENOMEM);

    retval = copy_creds(p, args->flags);
    if (retval)
        goto bad_fork_free;

    /* 检查 RLIMIT_NPROC 等配额与安全策略，失败返回 EAGAIN 或 EPERM */
    retval = copy_files(args->flags, p);
    if (retval)
        goto bad_fork_cleanup_fs;
    retval = copy_sighand(args->flags, p);
    if (retval)
        goto bad_fork_cleanup_files;
    retval = copy_signal(args->flags, p);
    if (retval)
        goto bad_fork_cleanup_sighand;
    retval = copy_mm(args->flags, p);
    if (retval)
        goto bad_fork_cleanup_signal;
    /* copy_namespaces()、copy_io()、copy_thread()、alloc_pid() 与 sched_fork() 依次执行 */
    return p;

bad_fork_cleanup_signal:
    cleanup_signal(p);
bad_fork_cleanup_sighand:
    release_sighand_struct(p->sighand);
bad_fork_cleanup_files:
    exit_files(p);
bad_fork_cleanup_fs:
    exit_fs(p);
bad_fork_free:
    free_task(p);
    return ERR_PTR(retval);
}
```

上面这段代码省略了中间大部分 `copy_*()` 与锁操作，但错误处理的骨架已经很清楚：每个 `bad_fork_*` 标签只负责释放它上面那几步成功获取的资源，跳转时按资源获取的逆序选择对应标签，不需要在每个失败点上重复写清理代码，这与 C 语言缺少析构机制直接相关，也是内核代码里被广泛遵守的约定。

`fork()` 失败在生产上最常见的原因是 `EAGAIN` 与 `ENOMEM`：前者通常意味着撞上了 `RLIMIT_NPROC`、`pid_max` 或者内核线程上限，后者意味着无法分配 `task_struct`、内核栈或页表；两者的区分在排障时很重要，前者要靠调整配额或者清理泄漏的进程，后者往往说明内存已经紧张，继续加大配额只会让情况恶化。

把 `copy_process()` 的三阶段与失败回滚画成一张图，主线就清楚了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["clone / fork 入口"] --> B["copy_process()"]
    B --> P["前置校验：flags 组合、权限与退出信号"]
    P -->|"失败"| R["bad_fork_* 逆序回滚"]
    P -->|"通过"| C["dup_task_struct()<br/>分配 task_struct 与内核栈"]
    C --> D["第一阶段：配额与安全检查<br/>RLIMIT_NPROC、LSM、ptrace"]
    D -->|"失败"| R["bad_fork_* 逆序回滚"]
    D -->|"通过"| E["第二阶段：复制资源<br/>creds、files、fs、signal、mm、nsproxy、copy_thread"]
    E -->|"失败"| R
    E -->|"通过"| F["第三阶段：编号与调度收尾<br/>alloc_pid、sched_fork、cgroup"]
    F -->|"失败"| R
    F -->|"通过"| G["wake_up_new_task() 入队"]
    G --> H["父进程返回子进程 PID<br/>子进程经 ret_from_fork 返回 0"]
    R --> I["返回 ERR_PTR：EAGAIN / ENOMEM / EPERM"]

    classDef ok fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef stage fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef err fill:#ff79c6,stroke:#ff79c6,color:#282a36
    class B,C,D,E,F,G,H ok
    class A,P stage
    class R,I err
```

图 2 copy_process 的三阶段与回滚路径。从上图不难看出，检查资格与复制资源并不是两个孤立步骤，任何一步失败都会沿着已经获取的资源逆序回滚，而父进程与子进程最终走向不同的返回路径，这正是 `fork()` 返回两次的实现方式。

资格、资源与调度这三段走完，一个新进程已经具备了运行的资格，接下来要看的，是 `fork()` 最常被误解、也最容易被低估的那部分成本：写时复制。

## 写时复制：fork 只复制页表，剩下的交给缺页异常

把 `copy_mm()` 展开，我们就能看到 `fork()` 最核心的那笔交易：父进程把页表复制给子进程，把每一对可写页表项改成只读，再把同一个物理页的引用计数加一，整个过程中没有任何用户数据被搬动。

`dup_mm()` 先分配一个新的 `mm_struct`，再调用 `dup_mmap()` 复制父进程的 VMA 集合；`dup_mmap()` 会新建一批 `vm_area_struct`，逐段调用 `copy_page_range()`，后者沿四级页表向下走，只有父进程实际映射了物理页的那些 PTE 才需要复制，空的页表分支不会被分配。

```c
/* mm/memory.c，大幅简化：复制一个可写 PTE 时的写保护与引用计数 */
static inline int copy_present_pte(struct vm_area_struct *vma,
                                   unsigned long addr,
                                   pte_t *dst_pte, pte_t *src_pte,
                                   pte_t pte, int *rss)
{
    struct folio *folio;

    if (!pte_present(pte))
        return 0;

    if (pte_write(pte)) {
        ptep_set_wrprotect(vma->vm_mm, addr, src_pte); /* 父进程 PTE 置只读 */
        pte = pte_wrprotect(pte);                      /* 子进程 PTE 也置只读 */
    }

    folio = vm_normal_folio(vma, addr, pte);
    if (folio)
        folio_get(folio);                              /* 物理页引用计数 +1 */
    set_pte_at(vma->vm_mm, addr, dst_pte, pte);
    return 0;
}
```

上面这段代码里有三个动作决定了写时复制的语义：父进程原来可写的 PTE 被 `ptep_set_wrprotect()` 改成只读，子进程拿到的那一份 PTE 同样只读，物理页的引用计数通过 `folio_get()` 加一；父进程原本可写的 TLB 表项也要被刷新，否则 CPU 仍可能按旧的写权限缓存它，这会带来一次跨核的 TLB 失效开销。

标记成只读之后，父子双方对同一物理页的读取可以继续并行，各自读到同样的内容，没有任何额外开销；只有当其中一方尝试写入时，CPU 才会因为 PTE 的只读位触发缺页异常，进入 `handle_mm_fault()`，再由 `do_wp_page()` 判断这一页是不是写时复制页。

```c
/* mm/memory.c，大幅简化：写保护缺页的分支 */
static vm_fault_t do_wp_page(struct vm_fault *vmf)
{
    struct folio *folio = vmf->folio;

    /* 独占页：只有当前进程映射它，且没有被 GUP 钉住 */
    if (folio_ref_count(folio) == 1 && folio_test_anon(folio))
        return wp_page_reuse(vmf);   /* 直接把 PTE 改回可写，不复制 */

    return wp_page_copy(vmf);        /* 共享页：分配新页、复制内容、改 PTE */
}
```

上面这段代码只保留了主干，真实实现还要检查 `PageAnonExclusive`、`mapcount`、GUP pin 与 CMA 等条件，判断一页是否真的只有当前进程在写；如果确认独占，`wp_page_reuse()` 只要把 PTE 改回可写就结束了，如果确认共享，`wp_page_copy()` 会分配一个新页、把旧页内容复制过去、更新反向映射与引用计数，旧页的引用计数减一。

**当一页的引用计数只剩 1 时，内核直接把写保护去掉，根本不分配新页。** 这句话解释了为什么写时复制的收益常常比表面上看到的更大：如果父子进程中的一方在另一方写入之前就退出了，或者某一页始终只有一方在写，那么这一页永远不会被真正复制。

引用计数并不总是 2，`fork()` 可以连续调用，A 进程 `fork` 出 B、B 再 `fork` 出 C，此时某个物理页可能被三个进程共享，引用计数就会是 3；反过来，`fork()` 之后父进程立刻 `execve()`，子进程的旧页表会被整棵丢掉，那些共享页也就没有机会被复制。

把一次 `fork()` 与随后的一次写入画成时序图，共享与分叉的时机就很清楚了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant P as 父进程
    participant K as 内核
    participant C as 子进程
    P->>K: fork()
    K->>K: dup_mm() 复制页表
    K->>K: 双方 PTE 置只读，folio 引用计数 +1
    K-->>P: 返回子进程 PID
    K-->>C: 返回 0（经 ret_from_fork）
    P->>K: 写变量 X，触发写保护缺页
    K->>K: do_wp_page()：引用计数 > 1
    K->>K: wp_page_copy() 分配新页并复制
    K-->>P: 父进程 PTE 指向新页并改为可写
    C->>K: 读变量 X
    K-->>C: 直接读原共享页，无缺页
    Note over P,C: 直到任何一方写入之前，物理页始终共享
```

图 3 写时复制的共享与分叉时机。如上图所示，`fork()` 只复制页表并给物理页加一次引用，父进程的写入会触发一次缺页异常并在 `do_wp_page()` 里分叉出新页，而子进程的读取仍然落在原来的共享页上，不需要任何异常处理。

写时复制还提供了一个让父进程主动排除某些映射的开关，`madvise(MADV_DONTFORK)` 会在对应的 VMA 上设置 `VM_DONTCOPY` 标志，`dup_mmap()` 遍历到这段 VMA 时直接跳过，既不复制页表也不在子进程里建立映射。

```c
void *buf = mmap(NULL, 1UL << 30, PROT_READ | PROT_WRITE,
                 MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
if (buf != MAP_FAILED)
    madvise(buf, 1UL << 30, MADV_DONTFORK);
```

上面这段代码把一个 1 GB 的匿名映射排除在 `fork()` 的复制范围之外，子进程访问这段地址会触发 `SIGSEGV`，父进程自己不受影响；RDMA 注册缓冲区、GPU 显存映射以及某些依赖固定物理地址的设备映射常常用这个标志，避免子进程继承它们之后破坏原有的唯一性假设。

与 `MADV_DONTFORK` 相对的是 4.14 引入的 `MADV_WIPEONFORK`，它不跳过这段 VMA，而是在子进程里把这些页清零，适用于希望在 `fork()` 之后让子进程拿到干净缓冲区的场景；两者都不是写时复制，前者是直接不映射，后者是主动清空内容。

把写时复制与映射类型放在一起对照，很多困惑就能一次说清。

| 映射方式 | `fork()` 之后的行为 | 是否触发写时复制 |
| :--- | :--- | :--- |
| `MAP_PRIVATE` 匿名映射（堆、栈） | 页表项置只读，父子共享物理页 | 写入时触发 |
| `MAP_PRIVATE` 文件映射（共享库） | 只读页保持只读，可写数据段置只读 | 只读页不会，可写段会 |
| `MAP_SHARED` 匿名映射 | 双方继续映射同一个物理页 | 不会，本来就要共享 |
| `MAP_SHARED` 文件映射 | 双方继续共享，写入最终回写文件 | 不会 |

**只有 `MAP_PRIVATE` 的页才有写时复制语义，`MAP_SHARED` 在 `fork()` 之后仍然是真正的共享。** `MAP_SHARED | MAP_ANONYMOUS` 背后是 tmpfs 或匿名共享内存的页，父子进程对同一地址的写入互相可见，这不是 bug，而是共享内存本来就是靠这个语义工作的。

共享库的情况更细一些：可执行代码段是只读的 `MAP_PRIVATE` 文件映射，`fork()` 之后父子共享同一份物理页，而且由于页永远不可写，它们永远不会被写时复制；可写数据段（`.data`、`.bss`）虽然同样是 `MAP_PRIVATE` 文件映射，但在 `fork()` 之后会被置为只读，一旦写入就触发写时复制，复制出来的页变成匿名页，与磁盘上的文件再无关系。

**写时复制把 `fork()` 的成本从「复制数据页」降到了「复制页表」，但没有把成本降到零。** 被免除的是用户数据页的复制，留下的是页表复制、TLB 刷新、缺页异常处理，以及内存记账上的共享页重复计数。

先算页表复制的账：一个 RSS 为 10 GB 的进程执行 `fork()`，按 4 KB 页计算需要处理约 260 万个 PTE，每个 PTE 8 字节，光这些页表项本身就有 20 MB 左右，再加上各级页表页的分配与遍历，复制时间与进程实际映射的页数成正比；在长期运行、RSS 数十 GB 的 JVM 上执行 `fork()`，即使子进程马上 `execve()`，页面复制阶段也可能出现几十毫秒的停顿。`fork()` 期间 `dup_mmap()` 需要持有父进程的 `mmap_lock`，如果另一个线程正在大量 `mmap()`、`munmap()` 或 `mprotect()`，它会与 `fork()` 争用这把写锁，这也是高并发服务里 `fork()` 偶尔表现为延迟尖刺、而不只是内存复制开销的一个原因。

再算缺页异常的账：写时复制只是把复制成本从 `fork()` 时刻推迟到了写入时刻，如果父进程在 `fork()` 之后立刻遍历并修改大量内存，每个页都会触发一次写保护缺页，分配、复制、页表更新与 TLB 刷新加起来，总开销可能与直接复制数据相当甚至更高，差别只是成本从一次长停顿变成了大量小停顿。

最后是记账的账：`fork()` 之后父子进程共享的物理页会被分别计入双方的 RSS，`ps` 或 `/proc/[pid]/status` 里看到的 `VmRSS` 相加会大于实际占用的物理内存，判断真实独占份额要看 `Pss`。

```bash
$ grep -E '^(Rss|Pss|Shared_Clean|Private_Dirty):' /proc/1234/smaps_rollup
Rss:          1048576 kB
Pss:           524288 kB
Shared_Clean:  524288 kB
Private_Dirty:      0 kB
```

上面这份输出里 `Rss` 是 1 GB 而 `Pss` 只有 512 MB，说明其中一半物理页正被另一个进程共享，`Private_Dirty` 为 0 则说明这些页此时还没有被任何一方写入；一旦父进程开始写入，`Private_Dirty` 会上升，`Pss` 会逐渐向 `Rss` 靠近，这正是写时复制在分叉物理页的过程。

透明大页与页表复制的交互是一个需要留意的边界：开启 THP 之后，页表里一个 PMD 可能覆盖 2 MB 的内存，`fork()` 时的复制粒度与 COW 的处理方式会随内核版本对 PMD 级共享与拆分的实现而变化，不能假设成本永远与 4 KB PTE 的数量线性相关。更麻烦的是，THP 让一个页表项覆盖 2 MB，写保护缺页时可能触发 PMD 拆分，拆成 4 KB 页之后每次写入都要为单个小页复制，内存占用与缺页次数都会比关闭 THP 时更难预估。

把写时复制放到 Redis 的 `BGSAVE` 场景里，这笔账会变得非常具体：假设实例占用 20 GB 内存，`fork()` 出子进程遍历数据写快照，子进程不复制数据页，但父进程在子进程运行期间的每一次写入都会让对应的页在父子之间分叉。

极端情况下，父进程在快照完成之前把所有数据都改了一遍，物理内存占用会接近翻倍，达到 40 GB；这个现象不是 Redis 的实现缺陷，而是所有「`fork` 之后长时间不 `exec`」的用法都要面对的共同代价，运维上必须为 COW 留出内存余量，而不是按数据集大小 1:1 配置。

区分「`fork` 后马上 `exec`」与「`fork` 后长期驻留」是判断 `fork` 是否合适的第一道分水岭：前者的 COW 收益最大化、代价接近页表复制，后者的 COW 会持续触发，内存可能翻倍，`fork()` 到 `execve()` 之间那段窗口的长短，决定了这笔账单最终由谁承担。

## fork 的代价与陷阱：fork 炸弹、多线程死锁与继承规则

理解了写时复制，我们再看 `fork()` 在工程现场的另一面：接口只有一句无参数的调用，语义却给调用者留下了好几个必须自己处理的坑，这些坑大多集中在 `fork()` 返回之后、子进程 `execve()` 之前的那段窗口里。

最著名的一个坑是 fork 炸弹，它在 shell 里只有短短一行。

```bash
# 每个进程递归地复制自己，并把副本放进后台管道
:(){ :|:& };:
```

上面这行代码定义了一个名为 `:` 的函数，函数体调用自己两次并用管道连接、再放进后台，每次调用都产生两个新进程，进程数按指数增长；在没有任何限制的机器上，几秒钟之内就能把 PID 表与内存耗尽。

抵御它的机制有好几层，最基础的一层是 `RLIMIT_NPROC`，它限制某个真实 UID 名下的进程与线程总数，撞上限制时 `fork()` 返回 `EAGAIN`；容器场景里还有 cgroup 的 `pids.max`，systemd 则把它接到了服务单元的 `TasksMax` 上。

```bash
$ ulimit -u
63488
$ cat /sys/fs/cgroup/system.slice/app.service/pids.max
512
$ cat /sys/fs/cgroup/system.slice/app.service/pids.events
max 3
```

上面输出里的 `ulimit -u` 是当前 shell 的 `RLIMIT_NPROC` 额度，`pids.max` 是 cgroup v2 给这个服务设置的进程数上限，`pids.events` 里的 `max 3` 表示这个 cgroup 已经有三次创建进程被上限拒绝；这些限制的意义不只是防恶意攻击，一个因为 bug 而不断 `fork` 的服务，其破坏效果与 fork 炸弹完全相同。

**`RLIMIT_NPROC` 按真实 UID 统计而不是按进程统计，这既是它对 fork 炸弹有效的原因，也是同用户服务互相牵连的根源。** 以同一个用户运行的多个服务会共享同一个进程额度，一个服务把额度用满，其他同用户的服务也会跟着 `fork` 失败；另外这个限制统计的是线程而不是进程，一个开了几千个线程的程序同样会把它吃掉，root 用户或者持有 `CAP_SYS_RESOURCE` 的进程则可以绕过这项检查。`RLIMIT_NPROC` 只对普通用户生效，因此在容器里真正兜底的是 cgroup 的 `pids.max`；cgroup v2 的 `pids.events` 会记录触顶次数，排查 fork 风暴时它比 `ps` 的瞬时进程数更直接。

比 fork 炸弹更隐蔽的是多线程程序里的 `fork()`：POSIX 规定，在多线程进程中 `fork()` 之后，子进程只允许调用 async-signal-safe 函数，直到它调用 `execve()` 为止。

**在多线程进程里调用 `fork()`，子进程得到的只是调用线程的一份快照，其他线程持有的锁不会跟着消失。** 假设进程里有三个线程，线程 B 正在执行 `malloc()` 并且已经持有分配器的内部锁，此时线程 A 调用 `fork()`，子进程里只有 A 的副本，B 消失了，但 B 持有的那把锁在子进程的地址空间里仍然处于加锁状态，子进程如果再调用 `malloc()`，就会永远等在一把没有持有者的锁上。

`pthread_atfork()` 是标准给出的补救手段，它允许程序在 `fork()` 前后注册三组处理函数：`prepare` 在 `fork()` 之前按注册的逆序执行，通常用来获取关键锁；`parent` 与 `child` 分别在父进程和子进程里按注册顺序执行，用来释放这些锁。

```c
static pthread_mutex_t app_lock = PTHREAD_MUTEX_INITIALIZER;

static void prepare(void) { pthread_mutex_lock(&app_lock); }
static void parent(void)  { pthread_mutex_unlock(&app_lock); }
static void child(void)   { pthread_mutex_unlock(&app_lock); }

/* 注册之后，fork() 前后会依次调用 prepare、parent、child */
pthread_atfork(prepare, parent, child);
```

这段代码只保护了应用自己显式注册的那把锁，实际项目里还有 `malloc` 内部锁、`stdio` 的 `FILE` 锁、DNS 解析器锁以及第三方库的全局锁，它们未必注册了 `atfork` 处理函数，也无法保证注册顺序正确；`pthread_atfork()` 的实践效果因此并不理想，它只能降低概率，不能提供完整的保证。`pthread_atfork()` 注册的处理函数在执行顺序上也有讲究：`prepare` 按注册的逆序调用，以便后注册的锁先被获取，`parent` 与 `child` 按注册的正序调用，使用户代码在释放锁时保持与加锁相反的顺序；但第三方库并不保证注册，应用也很难知道一个库内部持有哪些锁，这套机制因此只能作为兜底而不是根治方案。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant B as 线程 B
    participant A as 线程 A
    participant K as 内核
    participant C as 子进程
    B->>B: malloc() 持有分配器锁
    A->>K: fork()
    K->>C: 只复制线程 A 的地址空间
    C->>C: 调用 malloc()
    C->>C: 等待一把被线程 B 持有、但 B 已不存在的锁
    Note over C: 死锁发生在子进程第一次 malloc() 时
```

图 4 多线程 fork 的锁状态继承。从上图不难看出，问题不在于 `fork()` 本身有 bug，而在于它只复制调用线程，其他线程在用户态持有的锁既不会被自动释放，也不会有人来唤醒等待者。

这条约束的根源在用户态，内核帮不上忙，因为内核不知道 `malloc` 内部有多少把锁；正统的解法只有两条：要么在 `fork()` 之后立刻 `execve()`，用新的程序映像把锁状态整个丢掉，要么在 `fork()` 前后用 `pthread_atfork()` 把所有关键锁都管起来，而前一条总是更可靠。

子进程在 `fork()` 之后能安全调用的函数集合比直觉小得多，`write()` 是 async-signal-safe 的，`printf()` 不是，`malloc()` 不是，`pthread_mutex_lock()` 也不是；很多事故的表现是子进程在 `malloc` 或 `printf` 里挂住，而排查时只看到父进程一切正常，关于线程与 futex 的实现细节，我在 [[Linux/进程与调度/11 内核同步与锁——原子操作、自旋锁、futex 与 RCU|内核同步与锁]] 那一篇里会继续展开。

文件描述符的继承是另一条容易忽略的规则：`fork()` 复制 `fdtable` 里的指针数组，但表项指向的 `struct file` 是共享的，文件偏移与打开状态因此对父子可见同一份；而 `O_CLOEXEC` 只在 `execve()` 时生效，`fork()` 本身不会关闭任何描述符。

```c
int lfd = socket(AF_INET, SOCK_STREAM, 0);
/* bind() 与 listen() 省略 */
if (fork() == 0) {
    close(lfd);          /* 子进程不关监听 fd，端口就多一个引用 */
    /* 处理连接或 execve */
}
```

上面这段代码里的 `close(lfd)` 是经典服务器模型的必做动作，子进程如果不关闭监听 fd，监听 socket 的引用计数就会多一份，父进程退出时端口仍然不会释放，重启服务时就会看到 `Address already in use`；现代接口把打开与 close-on-exec 合并成一个原子操作，例如 `open()` 的 `O_CLOEXEC`、`accept4()` 的 `SOCK_CLOEXEC` 与 `pipe2()` 的 `O_CLOEXEC`，多线程程序因此不会再出现「刚打开就被另一个线程 `fork` 出去」的窗口。

信号处置的继承规则在 `fork()` 与 `execve()` 之间并不相同：`fork()` 之后子进程完整继承父进程的处置表，包括自定义处理函数；`execve()` 会把捕获型处理函数全部重置为 `SIG_DFL`，但保留 `SIG_IGN` 的忽略设置，因为自定义处理函数指向的代码在新程序映像里已经不存在。

待处理信号也有类似的分野：子进程的 `pending` 队列在 `fork()` 之后是空的，父进程当前待处理的信号不会复制给子进程；`execve()` 之后待处理信号会保留，但那些处置函数被重置为默认动作的信号可能被丢弃，理解这两条才能解释「为什么信号在某些进程上突然消失了」这类问题。

一个以 `SIG_IGN` 忽略 `SIGCHLD` 的父进程在 `execve()` 之后新程序仍然忽略 `SIGCHLD`，如果新程序是一个需要 `wait` 子进程的服务框架，它会在完全不知情的情况下丢掉所有子进程退出通知，僵尸进程随之累积；反过来，一个显式注册了 `SIGCHLD` 处理函数的父进程在 `execve()` 之后处理函数被重置，新程序需要自己重新注册。`SIGCHLD` 被显式设置为 `SIG_IGN` 时，Linux 会按 POSIX 允许的方式自动回收子进程，避免僵尸堆积；默认的 `SIG_DFL` 并不会自动回收，这一点在写守护进程或容器 init 时经常被混淆。

守护进程的经典写法里有两个 `fork()`，第二个常常让初学者困惑。

```c
pid_t pid = fork();
if (pid > 0)
    _exit(0);              /* 第一次 fork：父进程退出，子进程成为孤儿 */
setsid();                  /* 脱离控制终端，成为新会话首进程 */
pid = fork();
if (pid > 0)
    _exit(0);              /* 第二次 fork：确保不再持有会话首进程身份 */
chdir("/");
umask(0);
/* 把 stdin、stdout、stderr 重定向到 /dev/null */
```

第一次 `fork()` 的目的是让进程成为孤儿，从而被 `init` 或 subreaper 收养并脱离原会话；`setsid()` 让调用者成为新会话的首进程，但调用者不能是进程组组长，所以必须先 `fork()` 一次；第二次 `fork()` 的目的不是「防止重新获得控制终端」这句流传很广但并不准确的概括，而是让新进程不再具备会话首进程身份，从而堵死通过打开终端设备重新获得控制终端、再被 `SIGHUP` 带走的路径。

这段代码里的每个 `fork()` 都必须在某处配对一个 `wait`，否则就会留下僵尸进程，第一个父进程退出后由 shell 回收，第二个子进程的退出状态则由 `init` 或 subreaper 负责回收，这条记账规则的完整细节，我在 [[Linux/进程与调度/05 进程的终结与善后——exit、wait 与僵尸进程|进程的终结与善后]] 那一篇里会展开。

还有一个与安全相关的边界：一个以 setuid 安装的程序在运行期间持有提升后的权限，它执行的每一次 `fork()` 都会把这些权限复制一份给子进程，如果子进程随后执行了一个用户可影响的程序，提权就可能完成。

防御手段有两层，一是让子进程在 `fork()` 之后立刻调用 `setuid()` 回到真实用户身份，或者用 `prctl(PR_SET_NO_NEW_PRIVS)` 禁止后续的权限提升；二是尽量用 `posix_spawn()` 而不是裸 `fork()` 来执行外部程序，因为 `posix_spawn()` 不允许在子进程里插入任意代码，也就没有「忘记降权」的机会。

**`fork()` 之后到 `execve()` 之前的窗口越短，能踩到的坑越少。** 这条经验可以解释为什么现代运行时更愿意把创建与装载合并，也解释了下一节要讨论的 `vfork()`、`posix_spawn()` 与 `clone3()` 各自在补哪一块短板。

## vfork、posix_spawn 与 clone3：三条替代路线

讲到这里，`fork()` 的收益与代价都已经摆在桌面上了：它能表达任意上下文修改，却默认复制页表，还要求调用者小心处理多线程与锁；接下来的三条路线，分别从页表复制、接口语义与参数扩展三个方向修补它。

`vfork()` 出现在 1980 年代的 BSD，动机非常直接：在那个还没有写时复制的年代，`fork()` 要完整复制地址空间，代价高得让人无法接受，于是 `vfork()` 选择让子进程直接使用父进程的地址空间，同时把父进程挂起，直到子进程调用 `execve()` 或退出。

**`vfork()` 用挂起父进程换掉了页表复制，代价是子进程必须在共享地址空间里守规矩。** 因为父子共用同一套页表与同一个用户栈，子进程在 `execve()` 之前对任何变量的修改都会直接影响父进程，从当前函数返回会把父进程的栈帧拆掉，调用 `exit()` 会冲刷父进程的 `stdio` 缓冲区，所以手册里给了一串禁令：子进程不能从当前函数返回、不能调用 `exit()`、不能修改任何数据，只能调用 `_exit()` 或 `execve()`。

```c
pid_t pid = vfork();
if (pid == 0) {
    execlp("ls", "ls", NULL);
    _exit(127);            /* 失败也只能 _exit，不能 exit，更不能 return */
}
```

上面这段代码展示的是 `vfork()` 唯一推荐的用法：子进程立刻 `execve()`，失败则 `_exit()`；违反这些约束不会得到编译器报错，而是以极其诡异的方式破坏父进程的状态，比如父进程恢复执行后发现自己的局部变量被改掉，或者栈已经无法正常返回。

在支持写时复制的现代内核上，`vfork()` 的性能优势已经很小，它的实现方式是让 glibc 走 `clone(CLONE_VM | CLONE_VFORK | SIGCHLD)`：`CLONE_VM` 让父子共享同一个 `mm_struct`，`copy_mm()` 只是调用 `mmget()` 增加引用计数而不会调用 `dup_mm()`，于是页表复制被完全省掉；`CLONE_VFORK` 让 `kernel_clone()` 在唤醒子进程之后调用 `wait_for_vfork_done()` 挂起父进程，等子进程 `execve()` 或退出时再唤醒。现代内核对 `vfork` 的优化只在共享地址空间这条路径上，若子进程在 `execve()` 之前执行了大量计算，父进程会被一直挂起，这段时间里父子都不能推进其他工作，所以它并没有比 `fork` 更普遍地更快。

这套机制在多线程程序里更加危险，因为被挂起的只是调用 `vfork()` 的那个线程，进程里的其他线程仍在这个共享地址空间里运行，子进程看到的并不是一个静止的世界；因此 `vfork()` 只适合「单线程、立刻 exec、绝不在子进程里写内存」的窄场景，现代代码更愿意用 `posix_spawn()` 来表达同样的需求。

`posix_spawn()` 是 POSIX 标准在 2001 年给出的进程创建接口，它的存在本身就是对 `fork()` 语义的一次妥协：标准委员会承认并非所有平台都能高效地实现 `fork()`，因此需要一个语义更受限、但可移植且高效的接口。

```c
int posix_spawn(pid_t *pid, const char *path,
                const posix_spawn_file_actions_t *file_actions,
                const posix_spawnattr_t *attrp,
                char *const argv[], char *const envp[]);
```

这个接口把「创建进程」与「装载程序」合并成一步，`file_actions` 用来表达 `open()`、`dup2()`、`close()`、`chdir()` 这些原本要在 `fork()` 与 `execve()` 之间手动完成的文件描述符操作，`attrp` 用来表达信号屏蔽字、信号默认处置、调度参数与 UID/GID 重置这些属性，调用者不再需要自己写子进程分支。

在 Linux 上，glibc 的 `posix_spawn()` 优先使用 `clone(CLONE_VM | CLONE_VFORK)` 加一段内部 trampoline 来实现，子进程在共享地址空间里只执行 libc 事先安排好的动作，然后立刻 `execve()`，这样既省掉了页表复制，又不会把父进程的栈交给用户代码；在不支持这套组合的平台上，它会退回 `fork()` 加 `execve()` 的传统路径。

**`posix_spawn()` 没有发明新的内核能力，它只是把「`fork` 之后立刻 `exec`」这个最常见用法做成了一条受限而高效的路径。** 它无法在子进程里执行任意代码，因此不能用来创建自定义命名空间、设置 cgroup 或执行只有系统调用才能完成的特殊准备，这些需求仍然要回到 `fork()` 或 `clone()`。

`vfork()` 与 `posix_spawn()` 都在解决「页表复制」与「窗口太长」这两个问题，但它们都没有解决接口本身的扩展性，`clone()` 的位标志早已用满，每增加一种创建选项就要复用已有的整数位或者新增系统调用号，`clone3()` 就是在这个背景下出现的。

`clone3()` 在 Linux 5.3 引入，它把创建进程的十几个参数收进一个 `struct clone_args`，并用一个独立的 `size` 参数告诉内核用户态传下来的结构体有多长，新增字段可以继续往结构体末尾追加，而不必改动系统调用号或者复用位标志。

```c
/* include/uapi/linux/sched.h，节选 */
struct clone_args {
    __aligned_u64 flags;        /* 与 clone 的 flags 含义相同 */
    __aligned_u64 pidfd;        /* 返回 pidfd 的用户态地址 */
    __aligned_u64 child_tid;
    __aligned_u64 parent_tid;
    __aligned_u64 exit_signal;  /* 子进程退出时发给父进程的信号 */
    __aligned_u64 stack;        /* 用户栈地址，fork 型调用传 0 */
    __aligned_u64 stack_size;
    __aligned_u64 tls;          /* CLONE_SETTLS 的线程局部存储 */
    __aligned_u64 set_tid;      /* 指定新进程在各级 PID 命名空间中的编号 */
    __aligned_u64 set_tid_size;
    __aligned_u64 cgroup;       /* CLONE_INTO_CGROUP 的 cgroup fd */
};
```

`clone3()` 的价值不只是把参数挪进结构体，它还承载了几个 `clone()` 难以表达的能力：5.7 加入的 `CLONE_INTO_CGROUP` 允许在创建时直接指定目标 cgroup，把「先创建、再写入 `cgroup.procs`」这两个步骤合成一次原子操作；`set_tid` 允许调用者在嵌套 PID 命名空间里指定子进程的编号；`pidfd` 字段则让创建与返回文件描述符在一次调用里完成。

`pidfd` 这个设计解决的是一个长期存在的竞态：父进程拿到 `fork()` 返回的 PID 之后，如果目标进程在父进程使用这个号码之前已经退出、号码又被复用，信号就可能打到另一个进程身上；`pidfd` 指向内核里的 `struct pid`，只要文件描述符还开着，目标身份就被钉住，后续可以用 `pidfd_send_signal()` 发信号，也可以用 `poll()` 或 `waitid(P_PIDFD)` 等它退出。`pidfd` 还能配合 `poll()` 等待进程退出，父进程不必再依赖 `SIGCHLD` 或轮询 PID，这在要管理大量子进程的运行时里能显著减少号码复用带来的误判。

`CLONE_INTO_CGROUP` 的动机同样具体：容器运行时想给新进程指定一个 cgroup，如果只能「先创建、再写 `cgroup.procs`」，新进程就会在错误的 cgroup 下短暂运行，占用不该占用的 CPU 或内存配额，还可能在这段窗口里触发 OOM；`clone3()` 把这个两步操作变成一步，创建出来的进程从一开始就落在目标 cgroup 里。

`clone3()` 的推广却并不顺利，2021 年 glibc 开始在创建线程时优先尝试 `clone3()`，而当时不少容器运行时与 Kubernetes 发行版的 seccomp 过滤器是按系统调用号白名单工作的：名单里没有 `clone3` 的编号，过滤器对未知系统调用返回了 `EPERM`，glibc 只对 `ENOSYS` 做回退，于是所有使用新 glibc 的容器在创建线程时都开始失败。

这场兼容性事故的教训超出了 `clone3()` 本身：系统调用白名单与新增系统调用之间存在结构性矛盾，运行时无法预知内核将来追加的编号，正确的做法是让过滤器对未知系统调用返回 `ENOSYS`，让用户态有机会回退到旧接口；修复之后 glibc 与容器运行时都补上了回退逻辑，但 `clone3()` 的普及因此被推迟了好几年。

把 `clone()` 的标志位放在一起看，线程、容器与 `fork` 的差别就能用同一套语言描述：`pthread_create()` 使用 `CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD | CLONE_SYSVSEM | CLONE_SETTLS | CLONE_PARENT_SETTID | CLONE_CHILD_CLEARTID`，容器创建则把 `CLONE_NEWNS`、`CLONE_NEWPID`、`CLONE_NEWNET`、`CLONE_NEWUTS`、`CLONE_NEWIPC` 与 `SIGCHLD` 组合在一起，前者共享得足够多以致于构成线程组，后者通过新建命名空间改变进程能看到的视图。`CLONE_CHILD_CLEARTID` 在子进程退出时把用户态 tid 清零并通过 futex 唤醒等待者，glibc 的线程回收正是靠它；`CLONE_SETTLS` 设置线程局部存储基址，没有它新线程无法访问自己的 TLS 变量。

`CLONE_VM` 并不必然意味着线程，两个不带 `CLONE_THREAD` 的执行流也可以共享地址空间，只是它们属于不同的线程组、各自有独立的 `signal_struct` 与 `task_struct`；`CLONE_PARENT` 让新进程的父进程指向调用者的父进程而不是调用者自己；`CLONE_NEWPID` 只影响之后创建的子进程，调用者自己不会因为一次 `clone` 就变成新命名空间里的 PID 1，这些组合规则正是 `copy_process()` 第一阶段要逐项校验的内容。

线程模型的完整拆解、`clone()` 标志的组合逻辑以及 Linux 为什么没有独立线程实现，我在 [[Linux/进程与调度/07 线程的真相——Linux 为什么没有真正的线程|线程的真相]] 那一篇里会继续展开。

把四条创建路线放在一张表里对照，选择依据会更清楚。

| 路线 | 核心机制 | 主要代价 | 适用场景 |
| :--- | :--- | :--- | :--- |
| `fork()` + `execve()` | 复制页表并置写时复制，子进程自由修改上下文 | 页表复制与 COW 缺页，窗口内需遵守 async-signal-safe | 需要任意子进程代码或复杂上下文准备 |
| `vfork()` + `execve()` | 共享父进程 `mm`，父进程挂起到 `exec` 或退出 | 共享地址空间语义危险，不能返回或修改数据 | 单线程、立刻 exec 的极窄场景 |
| `posix_spawn()` | 把创建与装载合并，`file_actions` 与 `attrp` 描述上下文 | 不能执行任意子进程代码，能力受接口限制 | 运行外部程序，只需 fd、信号、调度设置 |
| `clone()` / `clone3()` | 用标志位或结构体精确选择共享资源与命名空间 | 参数复杂，需要理解每一组标志的约束 | 线程、容器与需要原子 cgroup 归属的场景 |

这张表里最容易被误读的是 `posix_spawn()` 与 `vfork()` 的关系：前者在 Linux 上内部就走 `clone(CLONE_VM | CLONE_VFORK)` 这条路径，但它是库封装好的安全版本，调用者不能插进任意代码，因此比手写 `vfork()` 可靠得多；而 `vfork()` 在现代代码里几乎只应该出现在性能极度敏感且能严格遵守约束的运行时内部。

把「什么时候该用哪条路线」画成一张决策图，前面几节的内容就收拢到一起了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    Q["需要创建一个新的执行流"] --> T{"目标是线程还是独立进程?"}
    T -->|"线程"| TH["clone / pthread_create<br/>CLONE_VM、CLONE_FILES、CLONE_FS、CLONE_SIGHAND、CLONE_THREAD"]
    T -->|"独立进程"| E{"子进程是否马上 execve?"}
    E -->|"是，且只需 fd、信号与调度设置"| PS["posix_spawn<br/>file_actions + attrs"]
    E -->|"是，且需要自定义命名空间或 cgroup"| C3["clone3 + execve<br/>CLONE_NEW* / CLONE_INTO_CGROUP"]
    E -->|"否，需要保留 COW 地址空间运行子进程代码"| FK["fork / clone<br/>dup_mm + 写时复制"]
    PS --> P["需要原子指定 PID 或 pidfd 时改用 clone3"]
    C3 --> P

    classDef ask fill:#ff79c6,stroke:#ff79c6,color:#282a36
    classDef ans fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef note fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    class Q,T,E ask
    class TH,PS,C3,FK ans
    class P note
```

图 5 进程创建路线的选择依据。从上图不难看出，线程与独立进程的分叉在 `CLONE_THREAD`，进程创建内部的分叉在于子进程是否马上 `execve()`、是否需要自定义上下文，而 `posix_spawn()` 与 `clone3()` 分别覆盖了「标准装载动作」与「需要新内核能力」这两个方向。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux `fork()` 的内核实现、写时复制机制，以及 `vfork()`、`posix_spawn()` 与 `clone3()` 这三条替代路线。

回顾整条主线，我们先从 Unix 的复制而非创建哲学出发，理解了 `fork()` 为什么是一个三态返回值的接口，也看到了它把上下文修改窗口交给用户态所换来的表达力；接着沿系统调用入口走进 `kernel_clone()`，看清了 `copy_process()` 的检查资格、复制资源与调度收尾三个阶段，以及 `bad_fork_*` 标签按资源逆序回滚的工程手法；然后深入写时复制，解释了页表只读、缺页异常、引用计数与独占页复用如何配合，也算了页表复制、TLB 刷新、COW 缺页与 RSS 重复计数这几笔真实成本；最后梳理了 fork 炸弹、多线程 `fork`、文件描述符与信号继承这些陷阱，并对照了 `vfork()`、`posix_spawn()` 与 `clone3()` 各自补的短板。

**`fork()` 的本质，是把「复制资源容器」与「替换执行流内容」拆成两个独立动作。** 它让子进程在变成另一个程序之前拥有一段可以自由安排上下文的窗口，写时复制让这段窗口变得便宜，却从未让它变成零成本，而 `vfork()`、`posix_spawn()` 与 `clone3()` 都是在承认这一点之后，为不同场景切出的更窄路径。

在下一篇文章中，我们会顺着子进程 `execve()` 的调用继续往下走，进入 [[Linux/进程与调度/04 进程的灵魂替换——exec 家族与程序加载|exec 家族与程序加载]]，看看一个 ELF 文件如何替换掉当前进程的地址空间、信号处置与文件描述符表，以及 `execveat()`、`O_CLOEXEC` 与 `fd_exec` 这些边界到底是怎么工作的。

## 参考资料

1. Linux 内核源码，`kernel/fork.c`、`mm/memory.c`、`include/linux/sched/task.h`、`include/uapi/linux/sched.h`、`arch/x86/kernel/process.c`: https://github.com/torvalds/linux
2. Linux man-pages, *fork(2)*、*vfork(2)*、*clone(2)*、*clone3(2)*、*posix_spawn(3)*、*pthread_atfork(3)*、*execve(2)*: https://www.kernel.org/doc/man-pages/
3. Michael Kerrisk, *The Linux Programming Interface*, No Starch Press, 2010, Chapters 24–28.
4. W. Richard Stevens & Stephen A. Rago, *Advanced Programming in the UNIX Environment*, 3rd Edition, Addison-Wesley, 2013, Chapters 8–9.
5. Robert Love, *Linux Kernel Development*, 3rd Edition, Addison-Wesley, 2010, Chapter 3.
6. POSIX.1-2017, *posix_spawn()* 与 *fork()* 规范: https://pubs.opengroup.org/onlinepubs/9699919799/
7. Christian Brauner, *clone3()* 与 *CLONE_INTO_CGROUP* 相关内核补丁与 LWN 报道: https://lwn.net/Kernel/Index/
8. Linux Kernel Documentation, *Namespaces* 与 *The Linux Kernel API*: https://docs.kernel.org/
