---
title: "05 进程的终结与善后——exit、wait 与僵尸进程"
date: 2026-12-21
tags: [Linux, 内核, 运维, 容器]
keywords: [exit, _exit, exit_group, do_exit, exit_notify, wait4, waitid, SIGCHLD, 僵尸进程, 孤儿进程, subreaper, PID 1, pidfd, EINTR, core dump]
aliases: [进程的终结与善后, Linux 进程退出, 僵尸进程与孤儿进程, wait 与 SIGCHLD]
---

# 05 进程的终结与善后——exit、wait 与僵尸进程

**摘要：**

在上一篇文章中，我们看着 `execve()` 把进程的程序映像整体换掉，却刻意保留了进程身份；这篇文章要处理的是另一半：当这个进程走到终点，内核与父进程如何分工，把它的资源、状态与最后的痕迹逐一收走。文章从 `main()` 返回之后的 `exit()`、`atexit()` 与 `_exit()` 讲起，进入 `do_exit()` 看清地址空间、文件表、信号结构与命名空间为什么必须按那个顺序释放，再拆开 `wait` 状态整数里低七位、bit 7 与高八位各自承载的信息，以及 `waitid()` 与 `siginfo_t` 为什么更清晰。核心部分讨论僵尸进程：它到底占用了什么、为什么内核要故意留下 `task_struct`、为什么 `kill -9` 对它无效、为什么容器里的僵尸比裸机上更致命；随后沿着 `wait4()` 的睡眠与唤醒路径解释 `EINTR`、`SIGCHLD` 的合并、`SA_NOCLDWAIT` 与 `pidfd` 这几种等待方式。最后落到孤儿收养、`PR_SET_CHILD_SUBREAPER` 与容器 PID 1 的职责，以及 OOM Kill、core dump 这些异常退出路径上。读完之后，你应当能回答两个问题：一次进程退出究竟释放了哪些东西，以及父子进程之间那条「谁负责收尸」的责任链如何传递。

## 从 main() 的返回到 do_exit()：一次退出分三段

在上一篇文章中，我为你详细讲解了 [[Linux/进程与调度/04 进程的灵魂替换——exec 家族与程序加载|exec 家族与程序加载]]，知道了 `execve()` 如何换掉程序映像却保留进程身份，而今天我们从这条时间线的另一端往回看，看看一个进程走到终点时，它的资源与记录是怎样被一层层收走的。

一个 C 程序从 `main()` 返回，并不意味着进程立刻从系统里消失，返回值先被 `__libc_start_main()` 接住，再作为实参交给 `exit()`，而 `exit()` 到内核的 `do_exit()` 之间还隔着用户态善后、系统调用分发与内核回收三段完全不同的工作。

第一段发生在用户态：`exit()` 按注册顺序的逆序执行 `atexit()` 注册的回调，C++ 的全局对象析构通过 `__cxa_atexit()` 挂在同一套机制上，然后它冲刷所有 stdio 缓冲区，把还没写出去的数据交给 `write()`，最后才调用 `_exit(status)` 进入内核。

下面这个最小程序可以让你亲眼看到 stdio 缓冲区与 `_exit()` 的关系，把输出重定向到文件或者管道再运行它，观察 `hello` 出现了几次。

```c
#include <stdio.h>
#include <unistd.h>

int main(void)
{
    printf("hello");        /* 重定向到文件或管道时，先进入 stdio 缓冲区 */
    if (fork() == 0)
        _exit(0);           /* 若改成 exit(0)，子进程会再冲刷一次缓冲区 */
    return 0;
}
```

在终端上运行时 stdout 是行缓冲，`printf("hello")` 没有换行，字符串还留在缓冲区里；`fork()` 把整块缓冲区复制给子进程，如果子进程调用 `exit(0)`，父子两个进程会各自把 `hello` 写一遍，于是输出出现两次，而 `_exit(0)` 直接进入内核，跳过了冲刷，输出就只有一次。

这条规则是 `fork()` 之后必须使用 `_exit()` 而不是 `exit()` 的根本原因，也是很多守护进程在 `fork()` 之后立刻 `_exit(0)` 的原因：它们不想让子进程重复执行父进程注册的 `atexit` 回调，也不想把父进程残留的 stdio 缓冲区再写一遍。

`atexit()` 的几条规则值得单独记住：回调按注册顺序的逆序执行，后注册的先跑；`_exit()` 与 `abort()` 都不会执行这些回调；`fork()` 出来的子进程会继承父进程的回调表；而在信号处理函数里调用 `exit()` 是不安全的，因为 `exit()` 不是异步信号安全函数，它可能和主流程正在使用的 stdio 锁或堆锁撞在一起，信号处理函数里应当只用 `_exit()`。

C++ 的全局对象析构与动态库卸载时的清理走的是与 `atexit` 同一条链表，只是 glibc 用 `__cxa_atexit()` 额外记录了回调所属的 DSO，这样 `dlclose()` 时能只执行该共享库注册的析构函数；而 `execve()` 会直接丢弃整个地址空间，既不会执行 `atexit` 回调，也不会执行 DSO 析构，这也是为什么需要在 `exec` 之前自己把该刷的文件刷掉。

**`exit()` 与 `_exit()` 的分界，是用户态善后与内核回收的分界。**

这也意味着 `atexit` 只适合做锦上添花的清理，不能承担「必须完成」的职责：进程被 `SIGKILL` 杀死、发生段错误或者机器掉电时，这些回调根本没有机会执行，真正重要的收尾工作应该写在主流程的正常路径上，而不是寄托在进程退出的最后一道钩子上。

进入内核之前还有一个容易混淆的分支：系统调用表里同时存在 `exit` 与 `exit_group`，前者只结束调用它的那个线程，后者结束整个线程组。

glibc 的 `exit()` 与 `_exit()` 最终调用的是 `exit_group`，而 `pthread_exit()` 走的是只结束调用线程的 `exit` 系统调用，所以在多线程程序里调用 `exit()` 会杀掉整个进程，这常常是「只想结束一个工作线程，结果整个服务退出」这类故障的直接原因。

线程与进程在 Linux 内核里都对应 `task_struct`，区别只在 `clone()` 时共享了哪些资源，关于这一点我在 [[Linux/进程与调度/07 线程的真相——Linux 为什么没有真正的线程|线程的真相]] 那一篇里已经讲透，这里只需要记住 `exit` 结束一个执行流、`exit_group` 结束整个线程组。

`exit_group` 在内核里落到 `do_group_exit()`，它先把退出码写进 `signal->group_exit_code` 并置上 `SIGNAL_GROUP_EXIT`，再调用 `zap_other_threads()` 向线程组里的其它线程发送致命信号，等其它线程先后走到退出路径，最后一个退出者才触发进程级的统计与通知。

所有退出路径最终都会汇聚到 `do_exit()`，包括用户态的 `exit_group`、线程的 `exit`、致命信号、`execve()` 失败后的 `_exit()` 以及内核线程主动退出，它的主干顺序可以用一段简化代码表示。

```c
void __noreturn do_exit(long code)
{
    struct task_struct *tsk = current;
    ...
    exit_signals(tsk);          /* 置 PF_EXITING，处理信号与 group stop */
    tsk->exit_code = code;      /* 保存已经编码好的等待状态 */
    exit_mm();                  /* 释放地址空间，切到 lazy TLB */
    exit_sem(tsk);
    exit_shm(tsk);
    exit_files(tsk);            /* 关闭文件描述符表 */
    exit_fs(tsk);               /* 释放 cwd 与 root */
    exit_task_namespaces(tsk);  /* 脱离命名空间 */
    exit_thread(tsk);
    perf_event_exit_task(tsk);
    exit_notify(tsk, group_dead); /* 通知父进程，处理收养与自动回收 */
    tsk->state = TASK_DEAD;
    schedule();                 /* 切换到别的任务，永不返回 */
}
```

上面这段省略了审计、POSIX 定时器、cgroup 与核心转储相关的分支，但把顺序保留了下来：先离开调度与信号状态，再释放地址空间与 IPC 对象，接着关闭文件与文件系统上下文，最后才向父进程发出通知，这个顺序保证父进程被唤醒时，子进程自己的资源已经基本归还完毕。

`exit_signals()` 除了置位 `PF_EXITING`，还要处理「进程正停在 `SIGSTOP` 或者 group stop 里」这种边界：它会把任务从停止状态里唤醒并通知线程组，避免一个已经决定退出的线程卡在停止状态里无法走完退出流程。

在真正拆资源之前，`do_exit()` 还会结算一批「退出账」：POSIX 定时器在线程组最后一个成员退出时清理，进程记账（BSD process accounting）与 `taskstats` 会把这次退出的资源消耗记录进内核账本，审计子系统与 `cgroup` 的退出通知也在这里收尾；这些动作不改变进程能看到的语义，却决定了 `getrusage()`、`/proc` 统计与审计日志里能不能留下这次退出的记录。

`exit_mm()` 把进程的 `mm_struct` 引用计数减一，切换到 lazy TLB 模式，只有在真正释放页表与 VMA 时才归还物理资源；如果这个进程是 OOM Killer 选中的牺牲者，它还会在这里清掉 `TIF_MEMDIE`，让内存回收继续推进。

`PF_EXITING` 这个标志在这段时间里会被内核里的很多路径检查：信号投递路径看到它就不再给任务投递普通信号，`ptrace` 附加与文件描述符分配会避开正在退出的任务，调度器与内存回收也能据此判断这个任务不会再回到用户态。

`exit_files()` 释放文件描述符表并关闭所有未关闭的 fd，`exit_fs()` 放掉当前工作目录与根目录的引用，`exit_task_namespaces()` 脱离命名空间，`exit_thread()` 与 `perf_event_exit_task()` 清理线程相关的硬件与性能事件上下文，这些动作的先后顺序由「资源之间的依赖」决定，而不是随手排列的。

**进程的退出不是一次释放，而是两段式：`do_exit()` 归还资源，父进程的 `wait` 才释放最后的身份记录。**

`do_exit()` 的最后一步 `exit_notify()` 会把 `exit_state` 置成 `EXIT_ZOMBIE`，向父进程发出通知，然后进程进入 `TASK_DEAD` 并调用 `schedule()` 让出 CPU，从此再也不会回到这个函数里。

真正的最后一次释放发生在父进程调用 `wait4()` 之后的 `release_task()` 里，它把 `task_struct`、内核栈与 PID 从内核里摘掉，并把子进程的 CPU 时间与资源使用统计累加到父进程的账上。

为什么不在 `do_exit()` 里顺手把这些也释放掉呢？因为父进程调用 `wait` 时需要拿到子进程的退出码、终止信号、是否 core dump、资源使用量与 PID，这些信息必须有一个确定的对象继续承载，直到父进程来读取为止。

`exit_state` 与 `__state` 是两个容易混淆的字段：前者描述退出阶段，只有 `EXIT_ZOMBIE` 与 `EXIT_DEAD` 两个有效取值；后者描述调度状态，`TASK_DEAD` 只是其中一个；`ps` 里看到的 `Z` 来自 `exit_state == EXIT_ZOMBIE`，而不是 `TASK_DEAD`。

多线程进程的退出还有一层 `group_dead` 判断：只有线程组里最后一个线程退出时，`atomic_dec_and_test(&signal->live)` 才为真，进程级的记账、控制终端分离与父进程通知才会执行；中途退出的线程没有父进程可通知，内核会在 `exit_notify()` 里把它们直接标成 `EXIT_DEAD` 并回收。

把这三段旅程画成一张图，用户态善后、`do_exit()` 的资源归还与 `release_task()` 的最终释放就处在不同的时间点上。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["main() 返回或调用 exit()"] --> B["atexit 回调（逆序）与 stdio 冲刷"]
    B --> C["_exit(status) 或 exit_group(status)"]
    C --> D["do_group_exit：记录 group_exit_code，zap_other_threads"]
    D --> E["do_exit：PF_EXITING、释放 mm、files、fs、namespaces"]
    E --> F["exit_notify：exit_state 置为 EXIT_ZOMBIE"]
    F --> G{"父进程显式忽略 SIGCHLD 或设置 SA_NOCLDWAIT？"}
    G -->|"是"| H["autoreap：EXIT_DEAD，立即 release_task"]
    G -->|"否"| I["保留 task_struct、内核栈与 PID，等待 wait4"]
    I --> J["父进程 wait4：wait_task_zombie 取走状态"]
    J --> K["release_task：释放 task_struct、内核栈与 PID"]
    H --> K
```

如上图所示，从用户态调用 `exit()` 到 `task_struct` 真正被释放，中间隔着 `do_exit()`、`exit_notify()` 与 `release_task()` 三个不同的执行者，而僵尸状态正好对应「`do_exit()` 已经走完、`release_task()` 还没发生」的那段时间窗口。

对普通程序来说，这个窗口通常只有几毫秒，因为父进程要么正在 `wait4()` 里睡着，要么很快会调用它；只有当父进程忘了回收、被别的事情堵住或者根本不具备回收能力时，这个窗口才会被拉长成故障。

顺便把 `abort()` 与 `assert()` 的路径也交代清楚：它们通过 `SIGABRT` 终止进程，不执行 `atexit` 回调，也不保证冲刷 stdio 缓冲区，所以依赖 `atexit` 写日志的程序在崩溃场景下可能什么都留不下来。

如果进程是被信号杀死的，退出码的编码路径与正常 `exit()` 不同，`do_group_exit()` 收到的是信号编号与 core 标志的组合，而不是 `(status & 0xff) << 8`。

你可以用 `strace` 观察一个普通程序退出时究竟走了哪个系统调用，以及返回值是不是在用户态被改写。

```bash
$ strace -e trace=exit_group,exit ./app 2>&1 | tail -n 3
exit_group(3)                           = ?
+++ exited with 3 +++
```

输出里的 `exited with 3` 是 `strace` 根据 `exit_group` 的参数与 `wait` 状态翻译出来的，内核里留下的是 `(3 & 0xff) << 8` 这个已经编码好的整数，而不是用户态看到的 3。

这也是为什么第 05 篇必须先把退出状态讲清楚才能讨论僵尸与 `wait`：父进程读到的那个整数，是内核把正常退出、信号终止、停止与继续四种事件压缩进同一个 `int` 的结果。

## 退出状态如何编码：wait 返回的那个整数

内核里的 `exit_code` 是一个 `int`，但它并不是简单的退出码，而是把四种状态变化按位段拼接在一起：低 7 位放终止信号编号，bit 7 放 core dump 标志，高 8 位放正常退出时的退出码。

正常退出时，`exit` 与 `exit_group` 系统调用把参数截成 8 位再左移 8 位，写成 `(error_code & 0xff) << 8`，所以 `exit(256)` 在父进程看来是 0，`exit(-1)` 则会变成 255，这是 8 位退出码与 shell 传统共同作用的结果。

被信号终止时，低 7 位记录信号编号；如果这个信号触发了 core dump，bit 7 再置 1；此时高 8 位不再表示退出码，`WEXITSTATUS()` 的结果没有意义。

把这些位段与读取路径画成一张图，`wait` 返回值的结构就清楚了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    S["status（int，仅低 16 位有效）"] --> B0["bit 0-6：终止信号，0 表示正常退出"]
    S --> B7["bit 7：core dump 标志"]
    S --> B8["bit 8-15：退出码（仅正常退出有效）"]
    B0 --> E["WIFEXITED / WIFSIGNALED 判类别"]
    B7 --> K["WCOREDUMP 判断是否产生 core"]
    B8 --> X["WEXITSTATUS 取退出码"]
    E --> Y["被信号终止：WTERMSIG 取信号编号"]
    E --> Z["stopped：0x7f 标记；continued：0xffff"]
```

如上图所示，这个整数里同时塞了类别、信号、core 标志与退出码，读取它的唯一安全姿势是先判类别再取字段，直接拿 `status` 和某个退出码做比较会把类别位混进比较结果里。

POSIX 为此提供了一组宏：`WIFEXITED()` 判断是否正常退出，`WEXITSTATUS()` 取退出码，`WIFSIGNALED()` 判断是否被信号终止，`WTERMSIG()` 取信号编号，`WCOREDUMP()` 判断是否产生 core，`WIFSTOPPED()` 与 `WSTOPSIG()` 处理停止状态，`WIFCONTINUED()` 处理继续状态。

```c
int status;
pid_t pid = waitpid(child, &status, 0);
if (pid < 0) {
    perror("waitpid");
} else if (WIFEXITED(status)) {
    printf("exited with %d\n", WEXITSTATUS(status));
} else if (WIFSIGNALED(status)) {
    printf("killed by signal %d\n", WTERMSIG(status));
    if (WCOREDUMP(status))
        printf("core dumped\n");
} else if (WIFSTOPPED(status)) {
    printf("stopped by signal %d\n", WSTOPSIG(status));
}
```

上面这段代码的顺序不能颠倒：`WEXITSTATUS()` 只在 `WIFEXITED()` 为真时才有意义，`WTERMSIG()` 只在 `WIFSIGNALED()` 为真时才有意义，对停止状态调用退出码宏会得到一个看似随机、实际来自位段的数字。

shell 里的 `$?` 是这套编码在用户态的再一次投影：Bash 等 shell 在子进程被信号 `N` 终止时把 `$?` 设为 `128 + N`，所以 `SIGKILL` 对应 137、`SIGTERM` 对应 143、`SIGINT` 对应 130、`SIGABRT` 对应 134。

这个转换是 shell 自己做的，而不是内核直接返回 137，因为 `$?` 必须是一个 0 到 255 的单字节值，放不下完整的 `status`；理解了这层转换，你在容器日志里看到 137 时就能立刻想到「这个进程是被 `SIGKILL` 杀死的」，而不是「退出码是 137」。

```bash
$ sh -c 'exit 3'; echo $?
3
$ sh -c 'kill -9 $$'; echo $?
137
```

第一行里子 shell 正常退出，退出码 3 被原样写进状态的高 8 位；第二行里 shell 自己用 `SIGKILL` 杀掉自己，父 shell 看到的 `WIFSIGNALED()` 为真、`WTERMSIG()` 为 9，于是把 `$?` 记为 `128 + 9 = 137`。

`system()` 与 `popen()` 的 `pclose()` 返回的同样是这套 `wait` 状态，不是退出码本身；把 `system("false")` 的返回值直接和 1 比较会出错，正确做法是用 `WIFEXITED()` 与 `WEXITSTATUS()` 解码，或者直接用 `WIFEXITED(status) ? WEXITSTATUS(status) : ...` 的写法。

对于需要更清晰结果的程序，`waitid()` 提供了另一套表达：它把结果写进 `siginfo_t`，用 `si_code` 区分 `CLD_EXITED`、`CLD_KILLED`、`CLD_DUMPED`、`CLD_STOPPED`、`CLD_CONTINUED` 与 `CLD_TRAPPED`，用 `si_status` 携带退出码或信号编号。

```c
siginfo_t info;
if (waitid(P_PID, child, &info, WEXITED | WNOWAIT) == 0) {
    if (info.si_code == CLD_EXITED)
        printf("exit code = %d\n", info.si_status);
    else if (info.si_code == CLD_KILLED || info.si_code == CLD_DUMPED)
        printf("terminated by signal %d\n", info.si_status);
}
```

这段代码里的 `WNOWAIT` 是 `waitid()` 独有的一项能力：它只读取子进程的退出状态，但不把子进程从可等待状态里摘走，后续还可以再调用一次 `wait()` 真正回收；在调试器或者需要「先看一眼状态再决定谁回收」的场景里，这个语义非常有用。

`si_status` 的含义随 `si_code` 变化这一点也要记住：`CLD_EXITED` 时它是退出码，`CLD_KILLED` 与 `CLD_DUMPED` 时它是信号编号，而 `CLD_STOPPED` 与 `CLD_TRAPPED` 时它是导致停止或陷入的信号，直接把它当退出码用同样会读错。

`waitid()` 还会填上 `si_pid` 与 `si_uid`，前者是子进程在调用者 PID 命名空间里的进程号，后者是子进程的真实用户 ID；在需要按用户维度统计子进程退出、或者等待一组子进程时，这两个字段比 `waitpid()` 单独的返回值携带了更多上下文。

如果调用者还关心子进程的资源使用，`wait4()` 比 `wait()` 多一个 `rusage` 参数，可以拿到用户态时间、内核态时间、最大常驻内存与缺页计数；`wait3()` 是不带 `pid` 选择参数的旧接口，实际工程里更常用 `wait4()` 或 `waitid()`。

`waitpid()` 的 `pid` 参数还有几种选择语义：`pid > 0` 等待指定子进程，`pid == -1` 等待任意子进程，`pid == 0` 等待与调用者同一进程组的子进程，`pid < -1` 等待进程组号为 `-pid` 的子进程，这些选择与作业控制里的进程组概念一一对应。

停止与继续状态平时不会出现在 `wait` 的返回值里，除非调用者显式设置 `WUNTRACED` 或 `WCONTINUED`，或者子进程正被 `ptrace` 跟踪；shell 的作业控制正是依赖这两个选项知道前台进程何时被 Ctrl+Z 停下、何时被 `fg` 恢复。

`clone()` 创建的子进程如果 `exit_signal` 不是 `SIGCHLD`（甚至是 0 或 `-1`），父进程默认的 `wait` 不会把它当作普通子进程来等待，必须带上 `__WCLONE` 或者 `__WALL`；这类「clone 子进程」通常用于实现线程组或者自定义的进程管理器，混用普通 `wait` 与 `__WALL` 容易造成「子进程明明退出了，父进程却等不到」的现象。

`waitid()` 在 5.4 之后还支持 `P_PIDFD`，可以用一个 pidfd 指定要等待的进程；`P_PGID` 在 `id == 0` 时表示调用者当前所在的进程组，这两个扩展让等待接口可以配合 `pidfd` 与进程组抽象一起使用。

`waitid()` 从 2.6.9 就存在，`WCONTINUED` 从 2.6.10 开始支持，`__WALL` 从 4.7 起在等待被 `ptrace` 跟踪的子进程时自动隐含；如果子进程正被调试器跟踪，它的停止与退出事件会先报告给跟踪者，由跟踪者决定是否继续、分离或者把这些事件转交给真正的父进程。

把错误返回也过一遍：`wait` 家族在失败时返回 -1 并设置 `errno`，常见的 `EINTR` 表示被信号中断，`ECHILD` 表示没有可等待的子进程，`EINVAL` 表示选项非法；带 `WNOHANG` 时如果没有子进程状态变化则返回 0。

需要特别区分的是 `EINTR` 与「子进程还没退出」：`waitpid(pid, &status, 0)` 返回 -1 且 `errno == EINTR` 只说明等待被打断，子进程可能还在运行，调用者应该决定是重新等待还是先去处理信号。

`ECHILD` 同样有两种来源：一种是调用者从来没有子进程，或者子进程已经被别的线程回收；另一种是调用者显式把 `SIGCHLD` 设成了 `SIG_IGN` 或者设置了 `SA_NOCLDWAIT`，内核已经自动回收了子进程，于是 `wait` 在子进程全部结束之后以 `ECHILD` 失败。把 `ECHILD` 当成「出错了」直接退出，会让设置了自动回收的服务在第一次回收时误判。

`wait` 返回的是「任意一个已经改变状态的子进程」，多个子进程同时具备可回收状态时先返回哪个由内核遍历顺序决定，所以需要精确配对父子进程的程序应该始终用 `waitpid(child_pid, ...)` 指定目标。

最后再回到退出码的 8 位限制：很多守护进程用 0 表示成功、1 表示通用错误、2 表示用法错误、126 表示无法执行、127 表示命令不存在，这些约定都来自 shell 与 POSIX，而不是内核强制；内核只负责把低 8 位原样保存并在 `wait` 时交还。

这 8 位限制在编排系统里还会再叠一层约定：Kubernetes 的容器退出码、systemd 的 `SuccessExitStatus` 与 shell 的 `$?` 都建立在这套编码之上，只是各自对 128 以上的值做了不同解释，排查跨系统问题时先确认「这个数字是在哪一层翻译出来的」比背退出码表更重要。

## 僵尸进程：一份必须被领取的死亡证明

一个进程完成 `do_exit()` 之后、父进程调用 `wait` 之前，会停在 `EXIT_ZOMBIE` 状态，这就是僵尸进程（Zombie Process）：它已经死了，不再被调度，地址空间与文件表都已释放，但内核还保留着它的 `task_struct`、内核栈、PID、退出状态与记账信息。

把「已经释放」与「仍然保留」两边列清楚，僵尸的本质就一目了然：不再占用的是 CPU、用户态内存、页表、文件描述符表、工作目录与命名空间；仍然占用的是 `task_struct`、内核栈、PID 以及少量与信号和统计相关的内核对象。

这些残留对象不是免费的：在典型的 x86-64 配置下，一个 `task_struct` 大约 7KB 到 9KB，内核栈是 16KB（开启 KASAN 等调试选项后还会更大），加上 PID 结构与统计信息，一个僵尸在内核里要占二十多 KB 的 slab 内存。

反过来看，僵尸已经不再占用文件描述符、套接字端口、用户态内存与页表，所以它不会把监听端口占住，也不会出现在 `/proc/[pid]/maps` 里；把僵尸当成「内存泄漏」去查进程的 RSS 与 `smaps` 往往一无所获，因为它占的是内核 slab 与 PID 槽位，而不是用户态地址空间。

这些内存不会出现在任何进程的 RSS 里，因为 RSS 统计的是用户态地址空间的驻留页，而 `task_struct` 与内核栈属于内核对象，只有在 `/proc/slabinfo`、`/proc/meminfo` 的 `Slab` 或者 cgroup v2 的 `memory.stat` 里才能看到它们的影子。

线程退出与进程退出在这一点上并不对称：通过 `clone()` 创建、没有自己 `exit_signal` 的非组长线程在退出时会被内核直接标记为 `EXIT_DEAD` 并自动回收，父进程不会看到一个线程级僵尸；你在 `ps` 里看到的僵尸通常是进程组长，也就是一个完整的进程走到了 `EXIT_ZOMBIE`。

**僵尸不是死得不彻底，而是父进程还没有履行回收义务。**

内核为什么非要留着这些对象？最直接的原因是退出状态需要一个确定的地方存放，父进程调用 `wait` 时需要知道子进程是正常退出还是被信号杀死、退出码是多少、是否产生了 core dump，这些信息在子进程消失之后必须继续存在一段时间。

除此之外，`task_struct` 还承载着父子关系链表、线程组关系、CPU 时间与资源统计，以及 `/proc/[pid]` 下的若干观测文件；把这些信息复制到另一套独立的「退出记录」结构里当然可行，但代价是内核要维护一套新的生命周期，而让父进程参与回收的代价只是「必须调用 `wait`」。

从设计上看，僵尸是 Unix 进程模型里一次明确的职责划分：内核负责归还资源，父进程负责读取退出记录并确认回收，进程的死亡因此不是单方面完成的事件，而是一次需要两个进程配合的交接。

**僵尸进程已经死透，它留下的只是一条等待被读取的退出记录，`kill` 信号对它毫无意义。**

`kill -9` 对僵尸无效的原因就在「已经死透」这四个字里：信号的处理需要目标进程处于可被唤醒、可执行用户态或内核态代码的状态，而僵尸既不在运行队列上，也不再执行任何指令，内核在信号投递路径上会直接跳过 `PF_EXITING` 或 `EXIT_ZOMBIE` 的进程。

你仍然可以对僵尸执行 `kill -9 <pid>`，命令可能返回 0 表示「信号已发送」，但目标不会产生任何反应；真正能让僵尸消失的只有两件事：父进程调用 `wait` 读取状态并触发 `release_task()`，或者父进程先退出，让僵尸被转交给 `init` 或最近的 subreaper 并由后者回收。

被 `ptrace` 跟踪的子进程是另一条分支：它的退出与停止事件由跟踪者负责观察，跟踪者要用 `waitpid()` 把状态取走并决定是否分离，真正的父进程要等跟踪者分离之后才能回收；如果调试器忘了回收，被跟踪的僵尸同样会留在进程表里。

如果父进程自己卡在不可中断的 `D` 状态里，它无法执行 `wait`，僵尸就会一直留在系统里；这时杀掉父进程通常能让僵尸被新的收养者接管并回收，但如果父进程是容器里的 PID 1，杀掉它就意味着整个容器退出。

僵尸进程占用 PID 这一点比内存更危险：Linux 的 `pid_max` 在 64 位系统上默认是 32768（可以调大到 4194304），每个僵尸都会一直占着自己的 PID 槽位，当 PID 耗尽时 `fork()` 会返回 `EAGAIN`，整个系统或容器将无法创建新进程。

在容器里这个上限要小得多：cgroup 的 `pids.max` 经常被设为几百，而僵尸进程在被 `release_task()` 之前仍然挂在任务列表与 cgroup 里，会计入 `pids.current`，所以一个 `pids.max = 512` 的容器如果积压了 300 个僵尸，真正能用来创建线程与子进程的配额就只剩 200 出头。

cgroup v2 的 `pids` 控制器是在任务创建时记账、在 `release_task()` 调用 `cgroup_task_release()` 时销账的，这意味着僵尸与普通线程一样占着 `pids.current` 的额度；线程密集型服务本来就会把 `pids.current` 推高，如果再叠加僵尸，配额耗尽时表现出来的往往是「创建线程失败」或者 `fork()` 返回 `EAGAIN`，而不是一眼能看出的进程数过多。

`/proc/sys/kernel/pid_max` 的默认值与最大值在 64 位系统上分别是 32768 与 4194304，调大它能延迟 PID 耗尽的时刻，但每个僵尸仍然要占着内核对象与 PID 槽位，调大上限只是把「什么时候撞墙」往后推，而不是解决父进程不回收的根因。

内存侧的代价同样不能忽略：一个僵尸占用二十多 KB 内核对象，一万个僵尸就是两百多 MB 不可回收的 slab 内存；在开启内核内存记账的 cgroup v2 里，这部分内存还会计入容器的内存账本，而它不会出现在任何进程的 RSS 里，排查时很容易被误判成「内存泄漏但找不到泄漏点」。

为什么一个进程会产生僵尸？最直接的原因是父进程根本没有调用 `wait`，比如手写 `fork()` 逻辑时忘了回收、使用 `exec.Command.Start()` 启动子进程却没有调用 `Wait()`、用 `popen()` 打开管道却用 `fclose()` 而不是 `pclose()`。

第二种原因是父进程有回收逻辑，但被别的事情堵住了：单线程事件循环里执行了阻塞操作、父进程卡在锁或者 I/O 上、`SIGCHLD` 处理函数因为死锁或者异常没有跑到 `waitpid()`，子进程的退出记录就会一直留在那里。

第三种原因是父进程本身不具备回收能力：容器里的 PID 1 是一个普通的 shell 或者应用进程，它不处理 `SIGCHLD`、不调用 `wait`，于是所有被它收养的孤儿以及它自己启动的子进程在退出后都会变成僵尸，而且只要容器不重启就永远不会被清理。

还有一种容易忽略的情况是 `SIGCHLD` 被注册了处理函数，但处理函数里没有调用 `waitpid()`：注册处理函数只是让进程收到通知，内核不会因为你有处理函数就自动回收子进程。

要观察僵尸，最直接的命令是按状态筛选，再把它们按父进程聚合起来。

```bash
$ ps -eo pid,ppid,stat,comm | awk '$3 ~ /^Z/'
 12345  1234 Z    app
 12346  1234 Z    app
 12347  1234 Z    <defunct>

$ ps -eo stat= | grep -c '^Z'
3
```

上面输出里的 `Z` 是 `stat` 列的状态码，`<defunct>` 是 `ps` 对已经释放了 `comm` 的进程常用的占位名，而第二列 `PPID` 才是真正可行动的线索：它指向那个「该收尸却没有收尸」的父进程。

你还可以直接读 `/proc/[pid]/status` 与 `/proc/[pid]/stat`，僵尸在 `status` 里显示 `State: Z (zombie)`，在 `stat` 的第 3 个字段是 `Z`，`PPid` 字段给出父进程号；如果数量持续上涨，先按 `PPID` 聚合看是哪个父进程在累积，再判断它是没有回收逻辑还是被卡住了。

```bash
$ ps -eo pid,ppid,stat --no-headers | awk '$3 ~ /^Z/ {print $2}' | sort | uniq -c | sort -rn | head -n 3
    512 1234
     17 5678

$ grep -E '^task_struct ' /proc/slabinfo
task_struct          9821  10112    8192   4    8 : tunables ...
```

第一段输出按 `PPID` 聚合，把「有多少僵尸」转换成「哪个父进程失职」；第二段里的 `8192` 是 `task_struct` 的 slab 对象大小（实际数值随内核版本与配置变化），活跃对象数可以与僵尸总量相互印证。

父进程是「忘了回收」还是「卡住了」可以用几类信息区分：看 `/proc/[pid]/wchan` 停在 `do_wait` 或 `epoll_wait` 说明它只是没有回收逻辑或者事件循环没有处理，停在某个锁函数、I/O 函数上且上下文切换计数长期不动，往往说明它自己卡住了。

把僵尸的生命周期画成一张图，`EXIT_ZOMBIE` 与 `EXIT_DEAD` 之间的转换、以及自动回收的分支就清楚了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    R["子进程运行中"] --> E["do_exit：释放地址空间与文件表"]
    E --> Z["EXIT_ZOMBIE：保留 task_struct、内核栈与 PID"]
    Z -->|"父进程 wait4 或 waitid"| D["wait_task_zombie：取走状态并转为 EXIT_DEAD"]
    Z -->|"父进程退出：转交给 init 或 subreaper"| N["新父进程 wait：回收"]
    Z -->|"父进程显式忽略 SIGCHLD 或 SA_NOCLDWAIT"| A["autoreap：直接 EXIT_DEAD"]
    D --> F["release_task：释放 task_struct、内核栈与 PID"]
    N --> F
    A --> F
    Z -.->|"kill -9 无效：不在运行队列，无用户态代码"| Z
```

如上图所示，僵尸只有三条出路：被父进程 `wait` 掉、被新的收养者 `wait` 掉、或者在父进程显式忽略 `SIGCHLD` 时由内核自动回收；`kill` 不在其中。

容器里的僵尸问题比裸机更常见，原因是容器入口进程常常不是 init：一个 shell 脚本作为 PID 1 启动若干后台任务，脚本自己不回收孤儿，也不把 `SIGTERM` 转发给子进程，几小时之后容器里就积压了几百个僵尸，PID 配额被耗尽，健康检查开始失败。

排查容器僵尸时要注意视角问题：在容器内执行 `ps` 看到的是该 PID 命名空间的视图，僵尸的 `PPID` 可能是 1；在宿主机上看到的是宿主 PID 命名空间的视图，同一个僵尸的 `PPID` 是容器 PID 1 对应的宿主机进程号，两个数字都对，只是属于不同的命名空间层级。

```bash
$ ps -eo stat= | grep -c '^Z'
318

$ cat /sys/fs/cgroup/kubepods.slice/.../pids.current
480
$ cat /sys/fs/cgroup/kubepods.slice/.../pids.max
512
```

当 `pids.current` 接近 `pids.max`、而容器内的活跃进程数远小于这个值时，差额往往就是僵尸与被阻塞在回收路径上的任务；此时再去容器里按 `PPID` 聚合，就能找到失职的父进程。

治理僵尸的手段跟在裸机上没有本质区别：修改父进程代码补上 `wait` 是根治，部署一个真正的 init（`tini`、`dumb-init` 或者 `docker run --init`）把回收职责从应用里剥离出来是工程上更稳妥的做法，重启容器或杀掉失职父进程只能作为现场止血。

给父进程设置 `SA_NOCLDWAIT` 或者显式忽略 `SIGCHLD` 确实能让子进程不再变僵尸，但代价是彻底失去退出状态；对于需要知道子进程成败的服务来说，这并不是一个可接受的交换，只适合那些完全不关心子进程退出结果的进程管理器。

一个常见的线上案例是 Go 服务通过 `exec.Command` 调用外部工具做数据转换：如果代码里用了 `Start()` 却没有调用 `Wait()`，每次调用都会留下一个僵尸，运行几天后积累到几千个，容器内存缓慢上涨，重启后恢复，而进程自身的 RSS 看不出异常；修好 `Wait()` 或者改用 `Run()` 之后问题才会消失。

## wait4 的内核等待：轮询、睡眠、EINTR 与通知

用户态看到的 `wait()`、`waitpid()`、`wait4()` 与 `waitid()` 在内核里最终都落到 `do_wait()`，区别只在于 pid 选择方式、关注的事件类型与返回信息的形态。

`wait4()` 的入口是 `kernel_wait4()`：它把 `pid` 参数转换成对子进程、进程组或者任意子进程的选择，把 `options` 与 `WEXITED` 合并，然后调用 `do_wait()`；`wait()` 在 glibc 里是 `wait4(-1, &status, 0, NULL)` 的包装，`waitpid()` 则多传了 pid 与 options。

`options` 的组合决定了等待的语义：`WNOHANG` 表示没有可回收的子进程时立刻返回 0，`WUNTRACED` 与 `WCONTINUED` 让停止与继续事件也进入等待结果，`__WCLONE` 与 `__WALL` 处理通过 `clone()` 创建、`exit_signal` 不是 `SIGCHLD` 的子进程，`__WNOTHREAD` 排除同一线程组其它线程的子进程。

从 Linux 2.4 开始，同一线程组里的任意线程默认都可以等待其它线程创建的子进程，这让「哪个线程 fork 的就由哪个线程 wait」不再是默认语义；多线程程序如果希望只回收自己创建的子进程，需要 `__WNOTHREAD`，或者用 `clone()` 的 `exit_signal` 与 `__WCLONE` 把等待关系隔离开。

`do_wait()` 的核心是一个「先扫描、再睡眠、被唤醒后重扫」的循环，它先把一个等待队列项挂到 `current->signal->wait_chldexit` 上，再用 `TASK_INTERRUPTIBLE` 状态调用 `__do_wait()` 扫描子进程链表。

**`wait` 家族不是忙轮询，而是先扫一遍子进程链表，再挂到 `wait_chldexit` 上睡眠，由子进程的退出路径唤醒。**

如果扫描时找到了一个处于 `EXIT_ZOMBIE` 且满足条件的子进程，`wait_task_zombie()` 会取走状态并返回它的 PID；如果找到的是正在运行或者无权回收的子进程，`__do_wait()` 返回 `-ERESTARTSYS` 作为「暂时没有但值得继续等」的信号。

收到 `-ERESTARTSYS` 后，`do_wait()` 检查有没有待处理信号：有信号就跳出循环，把 `-ERESTARTSYS` 返回给系统调用层；没有信号就调用 `schedule()` 睡眠，等待子进程状态变化或者信号把自己唤醒，醒来之后再从头扫描一遍。

这个循环之所以要反复扫描，而不是依赖某次唤醒携带精确的结果，是因为 `wait_chldexit` 是一个共享的等待队列：多个线程可能同时等待不同的子进程，子进程退出时唤醒的是整个队列，被唤醒者只知道自己可能有活可干，具体哪个子进程已经就绪需要自己再扫一遍。

这种设计的代价在等待者很多时会显现出来：一个子进程退出会唤醒整个队列，每个被唤醒的线程都要重新扫描一遍子进程链表，扫描成本随等待者数量与子进程数量增长；`pidfd` 之所以对管理成百上千子进程的运行时很有吸引力，正是因为它把「一个事件对应一个 fd」交给 `epoll`，避免了信号合并与全队列唤醒。

子进程的退出路径最终会走到 `exit_notify()` 里的 `do_notify_parent()`，它一方面向父进程发送 `SIGCHLD`（或者子进程指定的 `exit_signal`），另一方面调用 `__wake_up_parent()` 唤醒父进程的 `wait_chldexit`；这两条路径相互独立，父进程把 `SIGCHLD` 阻塞了也照样能被 `wait` 的等待队列唤醒。

把父进程的睡眠与子进程的唤醒画成时序图，`wait` 的阻塞语义就不神秘了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant P as 父进程
    participant K as 内核 do_wait
    participant C as 子进程
    P->>K: wait4(child_pid, &status, 0)
    K->>K: 扫描 children 与 ptraced 链表
    K->>K: 加入 wait_chldexit，状态置 TASK_INTERRUPTIBLE
    K->>K: schedule() 睡眠
    C->>K: do_exit → exit_notify → do_notify_parent
    K->>P: 发送 SIGCHLD 并唤醒 wait_chldexit
    K->>K: 唤醒后重新扫描，命中 EXIT_ZOMBIE
    K->>K: wait_task_zombie：cmpxchg EXIT_ZOMBIE → EXIT_DEAD
    K->>K: release_task 释放 task_struct
    K-->>P: 返回子进程 PID 与状态
```

如上图所示，父进程在 `wait4()` 里睡着之后，把它叫醒的是子进程退出路径上的 `exit_notify()`；父进程醒来后还要自己重新扫描并完成 `cmpxchg`，这也是为什么多个线程同时等待同一个子进程时只有一个能拿到状态。

`wait_task_zombie()` 里最关键的一行是对 `p->exit_state` 的 `cmpxchg`：只有把状态从 `EXIT_ZOMBIE` 成功改成 `EXIT_DEAD` 或者 `EXIT_TRACE` 的那个线程才有权回收子进程，其它并发等待者会发现状态不再是 `EXIT_ZOMBIE`，于是继续扫描下一个候选。

如果调用者传了 `WNOWAIT`，`wait_task_zombie()` 只读取状态并取一份引用，不做这次状态转换，子进程仍然是僵尸，后续的 `wait` 还能再取一次，这就是 `waitid(..., WNOWAIT)` 能够「只看不收」的实现方式。

真正释放 `task_struct` 的工作在 `release_task()` 里：它会扣减 `RLIMIT_NPROC` 计数、把任务从 cgroup 记账里摘掉、从 PID 哈希表与进程链表上解绑 PID、唤醒等待在 `pid->wait_pidfd` 上的 `poll` 调用，最后通过 RCU 延迟释放 `task_struct` 与内核栈。

`release_task()` 还要把子进程的 CPU 时间、缺页次数与 I/O 统计累加到父进程的 `signal_struct` 上，这就是为什么父进程用 `times()` 或者 `getrusage(RUSAGE_CHILDREN)` 能看到已经回收的子进程消耗；如果子进程从未被回收，这些统计不会出现在父进程的 `cutime`/`cstime` 里。

`wait` 被信号打断的语义与 `SA_RESTART` 有关：`do_wait()` 在没有可回收子进程且检测到 `signal_pending()` 时返回 `-ERESTARTSYS`，系统调用返回路径会根据信号处理函数的 `SA_RESTART` 决定是自动重启这次调用，还是把 `EINTR` 返回给用户态。

无论 `SA_RESTART` 是否设置，等待循环都应该显式处理 `EINTR` 与 `ECHILD`，因为信号处理函数里可能已经顺手回收了子进程，重新等待时可能发现没有子进程可等，也可能需要先响应信号再继续等。

```c
for (;;) {
    pid_t pid = waitpid(target, &status, 0);
    if (pid == target) {
        handle_exit(status);
        break;
    }
    if (pid < 0) {
        if (errno == EINTR)
            continue;           /* 被信号打断，重新等待 */
        if (errno == ECHILD)    /* 没有可等待的子进程 */
            break;
        perror("waitpid");
        break;
    }
}
```

在信号密集的服务里，`waitpid()` 返回 `EINTR` 是正常现象而不是错误：`SIGTERM`、`SIGHUP`、`SIGCHLD` 都可能打断等待，把 `EINTR` 当成失败直接退出会让服务在收到一次无关信号时提前结束。

`SIGCHLD` 的语义需要单独拆开：它的默认处置是「忽略」，但这个默认忽略与显式调用 `signal(SIGCHLD, SIG_IGN)` 并不等价，前者仍然保留子进程的退出记录，后者会让内核在子进程退出时直接自动回收。

信号在 Linux 里的投递、阻塞与处理机制属于进程间通信的一部分，我在 [[Linux/进程与调度/10 进程间通信全景——管道、信号、共享内存与 Socket 的内核实现|进程间通信全景]] 那一篇里有完整梳理，这里只聚焦 `SIGCHLD` 与等待路径的配合。

```c
/* 处理函数里必须循环回收，因为标准信号不排队，多个子进程退出可能合并成一次 SIGCHLD */
static void on_sigchld(int signo)
{
    int status;
    while (waitpid(-1, &status, WNOHANG) > 0)
        record_child_exit(status);
}
```

上面这段代码里有两个关键点：一是 `SIGCHLD` 是标准信号，多个子进程几乎同时退出时内核只保留一个待处理实例，处理函数可能只被调用一次，所以必须用循环把可回收的子进程全部收掉；二是 `waitpid()` 在信号处理函数里是异步信号安全的，但 `record_child_exit()` 里如果调用了 `printf()` 或者其他非异步信号安全函数，就可能死锁。

如果想避免在异步信号处理函数里做复杂工作，可以把 `SIGCHLD` 的处理交给一个专门的线程：让所有线程都阻塞 `SIGCHLD`，再创建一个线程用 `sigwait()` 或者 `signalfd()` 同步接收信号，在那里可以安全地调用任意库函数与 `waitpid()`。

`signalfd()` 的用法与 `epoll` 更契合：它把指定信号变成一个可读的文件描述符，循环里可以把子进程退出与网络事件放在同一个事件循环中处理；无论用 `sigwait()` 还是 `signalfd()`，前提都是所有线程都阻塞了 `SIGCHLD`，否则信号可能落到某个没有准备的线程上。

`SA_NOCLDWAIT` 是比 `SIG_IGN` 更标准的写法：通过 `sigaction()` 设置 `SA_NOCLDWAIT` 之后，子进程退出不会变成僵尸，`wait` 与 `waitpid` 在子进程全部结束之后会以 `ECHILD` 失败；`SIG_IGN` 在 Linux 上也有同样效果，但 POSIX 早期标准没有规定，跨平台代码应该用 `SA_NOCLDWAIT`。

还有一个容易忽略的选项是 `SA_NOCLDSTOP`：它让子进程被停止或者继续时不再向父进程发送 `SIGCHLD`，对于只关心子进程退出的服务来说，这能减少无意义的信号打扰。

对于同时管理大量子进程的服务，`pidfd` 提供了一套不依赖 `SIGCHLD` 的等待方式：`pidfd_open()` 在 5.3 引入，它为指定进程返回一个文件描述符，这个 fd 不受 PID 复用影响，可以放进 `poll()` 或 `epoll()`，子进程退出时变为可读。

`pidfd` 相关的系统调用是分几个版本补齐的：`pidfd_send_signal()` 在 5.1 引入，`clone()` 的 `CLONE_PIDFD` 在 5.2 引入，`pidfd_open()` 在 5.3 引入，`waitid()` 的 `P_PIDFD` 在 5.4 引入，`pidfd_getfd()` 在 5.6 引入；使用前要确认目标内核版本。

```c
int pfd = syscall(SYS_pidfd_open, child_pid, 0);
struct epoll_event ev = { .events = EPOLLIN, .data.fd = pfd };
epoll_ctl(epfd, EPOLL_CTL_ADD, pfd, &ev);

/* 子进程退出时 epoll_wait 返回，再用 waitid(P_PIDFD) 取状态并回收 */
siginfo_t info;
waitid(P_PIDFD, pfd, &info, WEXITED);
```

`pidfd` 与 `waitid()` 是配合关系而不是替代关系：`pidfd` 负责稳定地指代一个进程并通知「它已经退出」，退出状态与回收仍然要通过 `waitid(P_PIDFD, ...)` 完成；它的价值在于把进程管理统一进 `epoll` 事件循环，并且避免了「拿着 PID 去操作时 PID 已经被复用」的竞态。

**`SIGCHLD` 只是通知，不是回收；标准信号还会合并，处理函数里必须循环 `waitpid(-1, WNOHANG)` 直到没有可回收的子进程。**

理解了等待路径，我们就能回答一个更根本的问题：当父进程先于子进程退出时，子进程由谁接手，而那个接手者又凭什么保证自己会调用 `wait`。

## 孤儿、subreaper 与容器 PID 1：责任链如何传递

孤儿进程（Orphan Process）指的是父进程先于它退出的进程，它与僵尸正好相反：僵尸是死掉的子进程等父进程来收，孤儿是仍然活着的子进程失去了父进程的照管。

孤儿本身并不会受到伤害，它继续运行，真正需要安排的是它将来退出时由谁来 `wait`；如果没有新的父进程接手，它退出后就会变成一个没人领取的僵尸。

因此内核在父进程退出时会调用 `forget_original_parent()`，把它的所有子进程重新挂到新的父进程名下，同时处理 `ptrace` 关系、`pdeath_signal` 以及进程组成员的信号通知。

选择新父进程的逻辑在 `find_new_reaper()` 里，顺序可以概括成三级：首先找同一线程组里还活着的线程，其次沿着 `real_parent` 链向上找最近一个声明过 `PR_SET_CHILD_SUBREAPER` 的祖先，最后回退到当前 PID 命名空间的 `init` 进程。

**孤儿进程本身不会被杀，真正需要安排的是它将来退出时由谁来 `wait`。**

把 `real_parent` 与 `parent` 分开是内核为 `ptrace` 与 subreaper 留出的空间：前者是创建它的生物学父亲，后者是当前对信号与回收负责的父进程，被调试器接管或者被 subreaper 收养时两者会分叉，`getppid()` 返回的是 `real_parent` 的 TGID，而决定 `SIGCHLD` 发给谁的通常是 `parent`。

`prctl(PR_SET_PDEATHSIG)` 是另一条与父进程死亡相关的机制：它让子进程在父进程死亡时收到指定信号，内核在重新挂接孤儿时会检查并投递这个 `pdeath_signal`；`execve()` 会把这个设置清零（见上一篇的保留与重置清单），而且设置之前要先检查 `getppid()` 是否已经变成 1，否则父进程可能在 `prctl()` 之前就已经退出。

父进程退出时，`reparent_leader()` 会把子进程的 `exit_signal` 重置为 `SIGCHLD`，如果子进程已经是一个僵尸，还会立刻通知新的父进程去回收；同时 `kill_orphaned_pgrp()` 会检查进程组是否变成了「孤儿进程组」，如果组里还有处于停止状态的成员，就向整个进程组发送 `SIGHUP` 与 `SIGCONT`。

这条规则解释了两个常见现象：终端关闭时，某些后台任务会收到 `SIGHUP` 而退出，是因为它们所在的进程组已经孤儿化且组内有停止的成员；`nohup` 与 `setsid` 之所以能让后台任务活下来，是因为它们让进程脱离了原会话，或者忽略了 `SIGHUP`。

守护进程的经典双 `fork` 模式也建立在这条收养规则上：第一次 `fork()` 之后父进程退出，子进程调用 `setsid()` 脱离终端再 `fork()` 出孙子进程并立刻退出，于是孙子进程成为孤儿，被 `init` 或最近的 subreaper 收养，从此不再依赖原来的会话与终端；这条链路我在 [[Linux/进程与调度/03 进程的诞生——fork 的内核之旅|fork 的内核之旅]] 那一篇里从 `fork()` 的角度讲过，这里的重点在于「每一对 `fork()` 都必须有人在某处配一个 `wait()`」。

普通的孤儿进程不会仅仅因为父进程退出就被杀，只有「进程组已经孤儿化」与「组内存在停止成员」同时满足时，内核才会发出那两条信号，这个精确的触发条件解释了为什么有些后台任务在终端关闭后安然无恙，另一些却被清理掉。

`PR_SET_CHILD_SUBREAPER` 在 Linux 3.4 引入，它允许一个进程声明自己愿意接管后代中的孤儿：调用 `prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)` 之后，它的后代中失去父进程的进程会被优先挂到它名下，而不是一路交给 `init`。

`find_new_reaper()` 在向上查找 subreaper 时会检查 PID 命名空间的层级，只接受同一命名空间层级内的祖先，因此 subreaper 不会跨 PID 命名空间把别的命名空间的孤儿抢过来；`PR_GET_CHILD_SUBREAPER` 可以查询当前标志。

`systemd` 用 subreaper 来管理服务单元产生的孤儿，`containerd-shim` 与 `tini` 这类容器 init 也用它来保证容器内的孤儿不会逃逸到宿主机的 `init`；对于普通业务进程来说，声明 subreaper 要保持谨慎，因为所有孤儿都会被送到自己这里，如果自己不具备回收能力，只是把僵尸的堆积点从别处搬到了自己身上。

容器里的 PID 1 是这个 PID 命名空间的 `init`，也是所有孤儿与无主进程的默认收养者，它与普通进程有三点本质差别，这三点决定了容器退出是否优雅、僵尸是否堆积。

如果你对容器里的进程视图与命名空间关系还不熟悉，可以先回看 [[云原生/容器运行时与镜像原理/01 容器的本质——从进程边界、Linux Namespace 到 OCI 运行时标准|容器的本质]] 那一篇，那里把 PID 命名空间的相对视图与 OCI 运行时标准放在了同一条线上。

第一点是信号语义：PID 命名空间的 `init` 只会接收自己安装了处理函数的信号（来自祖先命名空间的 `SIGKILL` 与 `SIGSTOP` 是例外，它们会被强制送达），这意味着如果容器的入口进程没有处理 `SIGTERM`，`docker stop` 发出的 `SIGTERM` 会被忽略，等到宽限期结束被 `SIGKILL` 杀掉，容器退出码就是 137。

第二点是回收职责：所有被收养的孤儿以及容器内产生的无主进程都会挂到 PID 1 名下，PID 1 必须调用 `wait` 回收它们，否则它们会以僵尸形态堆积在容器里；一个 shell 脚本作为 PID 1 时，脚本本身没有回收逻辑，它启动的后台任务退出后就会变成僵尸。

第三点是退出后果：PID 1 退出时，内核会向该 PID 命名空间里的所有进程发送 `SIGKILL`，此后在该命名空间里再 `fork()` 会失败并返回 `ENOMEM`；容器的退出码由 PID 1 的退出码决定，因此 PID 1 需要正确传递信号与退出状态，而不是自己先退出留下满地进程。

这也解释了 `docker stop` 的行为链条：它先向容器 PID 1 发送镜像 `STOPSIGNAL` 指定的信号（默认是 `SIGTERM`），等宽限期结束再发送 `SIGKILL`；如果 PID 1 没有为这个信号安装处理函数，信号会被 PID 1 忽略，宽限期一过就是 `SIGKILL` 与退出码 137。镜像可以用 `STOPSIGNAL` 改掉停止信号，例如有些程序用 `SIGQUIT` 触发优雅退出，前提仍然是 PID 1 真的处理了那个信号。

`tini`、`dumb-init` 与 `docker-init` 这类工具的核心逻辑非常短：把收到的信号转发给子进程、回收所有被收养的孤儿、以自己的退出码反映子进程的退出结果；`docker run --init` 会自动注入这样一个 init，Kubernetes 里则可以把 `tini` 作为入口，或者要求应用自己处理信号与回收。

在 Kubernetes 里，每个容器默认拥有独立的 PID 命名空间，容器入口程序就是该命名空间的 PID 1；Pod 的 `shareProcessNamespace` 打开后多个容器共享同一个 PID 命名空间，进程视图与回收责任都会随之改变，排查前要先确认这个字段；而 `containerd-shim` 作为宿主机上的 subreaper，保证容器退出后留下的孤儿不会逃逸到宿主机的 `init`，这条链路我在 [[云原生/容器运行时与镜像原理/04 现代容器运行时链路——CRI、containerd、shim v2 与 runc 进程模型|现代容器运行时链路]] 那一篇里也拆过。

**容器里的 PID 1 不是普通进程，它是这个 PID 命名空间的 `child_reaper`，必须转发信号并回收所有孤儿。**

把孤儿收养与 PID 1 的职责画成一张图，`find_new_reaper()` 的三级选择与容器退出的连锁反应就能对上。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["父进程退出：exit_notify → forget_original_parent"] --> B{"同一线程组还有活着的线程？"}
    B -->|"是"| C["交给该线程继续担任父进程"]
    B -->|"否"| D{"real_parent 链上有同命名空间层级的 subreaper？"}
    D -->|"是"| E["交给最近的 subreaper"]
    D -->|"否"| F["交给当前 PID 命名空间的 init（PID 1）"]
    C --> G["更新 real_parent 与 parent，子进程继续运行"]
    E --> G
    F --> G
    G --> H{"孤儿将来退出时谁 wait？"}
    H -->|"新父进程回收"| I["正常释放，不产生僵尸"]
    H -->|"PID 1 不回收"| J["僵尸在容器内累积，pids.current 上升"]
    K["容器 PID 1 退出"] --> L["内核向命名空间内所有进程发送 SIGKILL"]
    L --> M["后续 fork 返回 ENOMEM，容器退出码为 PID 1 的退出码"]
```

如上图所示，`find_new_reaper()` 的三级选择决定了孤儿最终落到谁手里，而容器里如果 PID 1 不具备回收能力，孤儿退出后就会变成僵尸堆积下来，最终耗尽 cgroup 的进程配额。

排查容器僵尸时，除了在容器内按 `ps` 聚合，还可以从宿主机侧看 cgroup 的 `pids.current` 与 `pids.max`；如果两者接近，而容器内活跃进程很少，差额往往就是僵尸与被卡在回收路径上的进程，容器内的 `ps` 与宿主机的 `ps` 分别展示两个 PID 命名空间的视图，需要先确认自己在哪一层看。

治理上的优先级也很清楚：能在代码里补 `wait` 的，先把父进程的回收逻辑补上；不能改应用的，用 `--init` 或者 `tini` 给容器加一个真正的 PID 1；已经在故障现场的，杀掉失职的父进程可以把僵尸转交给新的收养者，重启容器能一次性清空所有积压的僵尸，但如果没有修复根因，僵尸还会重新长出来。

异常退出路径还要补上两类：一类是被信号杀死，`SIGKILL` 不能被捕获、阻塞或忽略，`SIGTERM`、`SIGINT` 可以被处理函数接管，进程被信号杀死时 `do_group_exit()` 收到的是信号编号与 core 标志，父进程看到的是 `WIFSIGNALED()` 与 `WTERMSIG()`；另一类是内存耗尽时 cgroup 或全局 OOM Killer 发出的 `SIGKILL`。

在没有日志的容器退出场景里，137 是 OOM Kill 最常见的痕迹，但它不是唯一解释：`docker stop` 宽限期结束后的 `SIGKILL`、健康检查失败后的强制终止、人为的 `kill -9` 都会得到 137；确认 OOM 需要看 cgroup 的 `memory.events` 里的 `oom_kill` 计数、`dmesg` 里的 OOM 日志以及 Kubernetes 的 `lastState.terminated.reason`，这一机制我在 [[Linux/内存管理/06 OOM Killer：内存耗尽时内核如何做出生死抉择|OOM Killer]] 那一篇里详细展开过。

core dump 是另一条会影响退出路径的分支：当进程收到会产生 core 的致命信号时，内核在信号交付路径上、真正进入 `do_exit()` 之前调用 `do_coredump()`，是否生成 core 由 `RLIMIT_CORE`、`/proc/sys/kernel/core_pattern` 与 `fs.suid_dumpable` 共同决定。

现代发行版通常把 `core_pattern` 配成管道，把 core 交给 `systemd-coredump` 或者自定义程序处理，这解决了「core 文件太大、放哪里都不合适」的问题，但也意味着 core dump 的写入速度会影响进程退出的时间；对内存很大的进程来说，`do_coredump()` 可能持续数秒，期间进程停在退出路径上。

特权进程的 `dumpable` 属性也会被内核调整：setuid 之后进程默认被标记为不可 dump，避免把提权进程的内存与凭据写进 core 文件，需要调试时可以通过 `fs.suid_dumpable` 或 `prctl(PR_SET_DUMPABLE)` 调整，但要清楚 core 文件里可能包含密钥与敏感内存。

内核线程的退出不走 `exit_group` 的常规路径，而是通过 `kthread_stop()` 设置停止标志并唤醒线程，由线程自己在主循环里检查 `kthread_should_stop()` 后调用 `kthread_exit()` 或返回；内核线程不能被 `SIGKILL` 强制终止，因为它可能正持有锁或者处于不可中断的上下文里，强行终止会破坏内核状态。

把这些异常路径与正常退出放在一起，进程的死亡可以被概括成一条需要两个进程配合完成的链路：子进程负责把资源归还、把状态留下，父进程（或者它的替代者 init、subreaper）负责读取状态并触发最终回收。

## 总结

在今天这篇文章中，我为你详细讲解了进程从 `exit()` 到 `do_exit()` 的退出路径、`wait` 状态的按位编码、僵尸进程的成因与治理、`wait4()` 的睡眠唤醒机制，以及孤儿收养与容器 PID 1 的责任链。

回顾整条主线，我们先从 `main()` 返回之后的用户态善后出发，看清了 `atexit` 回调、stdio 冲刷与 `_exit()` 的分工，以及为什么 `fork()` 之后的子进程必须用 `_exit()`；接着进入 `do_exit()`，理解了地址空间、文件表、IPC 对象与命名空间为什么按那个顺序释放，以及 `do_exit()` 为什么留下 `task_struct` 与内核栈交给父进程的 `wait` 去释放。

然后我们拆开了 `wait` 返回的那个整数，把低 7 位的信号、bit 7 的 core 标志与高 8 位的退出码分开，解释了 `$?` 的 `128 + N` 与容器里 137 的来源；接着围绕僵尸进程说明了它占用的内核对象、`kill -9` 为什么无效、容器里 `pids.max` 为什么更危险；最后沿着 `wait4()` 的等待队列、`SIGCHLD` 的合并与 `SA_NOCLDWAIT` 的语义走到 `pidfd`，并落到孤儿收养、`subreaper` 与容器 PID 1 的三项职责上。

**进程的死亡是一条需要两个进程配合完成的链路：一个负责退出，另一个负责收尾。** 理解了这条责任链，`fork()` 与 `wait()` 的配对、僵尸与孤儿的关系、`SIGCHLD` 为什么必须循环回收、以及容器里为什么需要一个真正的 PID 1，就不再是彼此孤立的知识点。

在下一篇文章中，我会接着讲 [[Linux/进程与调度/06 进程状态机——TASK_RUNNING 到 TASK_DEAD 的完整生命周期|进程状态机]]，把 `TASK_RUNNING`、`TASK_INTERRUPTIBLE`、`TASK_UNINTERRUPTIBLE`、`TASK_STOPPED` 与 `TASK_DEAD` 之间的转换完整串起来，看清一个进程在调度器眼里究竟是怎样活着与死去的。

## 参考资料

1. Linux 内核源码, `kernel/exit.c`、`kernel/fork.c`、`kernel/signal.c`、`fs/coredump.c`、`include/linux/wait.h`、`include/uapi/linux/wait.h`: https://github.com/torvalds/linux
2. Linux man-pages, *wait(2)*、*waitid(2)*、*wait4(2)*、*exit(2)*、*exit_group(2)*、*_exit(3)*、*sigaction(2)*、*signal(7)*、*pidfd_open(2)*、*pid_namespaces(7)*、*prctl(2)*、*core(5)*: https://www.kernel.org/doc/man-pages/
3. Linux Kernel Documentation, *The /proc Filesystem* 与 *sysctl/kernel*: https://docs.kernel.org/filesystems/proc.html
4. Linux Kernel Documentation, *Control Group v2*（`pids` 与 `memory` 控制器）: https://docs.kernel.org/admin-guide/cgroup-v2.html
5. Michael Kerrisk, *The Linux Programming Interface*, No Starch Press, 2010, Chapters 26–27, 34.
6. W. Richard Stevens & Stephen A. Rago, *Advanced Programming in the UNIX Environment*, 3rd Edition, Addison-Wesley, 2013, Chapter 8.
7. Linux man-pages, *pid_namespaces(7)*（PID 命名空间 init 的信号与收养规则）: https://man7.org/linux/man-pages/man7/pid_namespaces.7.html
8. Linux Kernel Documentation, *Cgroup v2 Memory Controller*（`memory.events` 与 `oom_kill`）: https://docs.kernel.org/admin-guide/cgroup-v2.html#memory
