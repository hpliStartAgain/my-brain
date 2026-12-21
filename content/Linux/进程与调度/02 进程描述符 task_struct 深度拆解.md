---
title: "02 进程描述符 task_struct 深度拆解"
date: 2026-12-21
tags: [Linux, 内核, 调度, 并发编程]
keywords: [task_struct, thread_info, sched_entity, __state, mm_users, mm_count, active_mm, cred, commit_creds, files_struct, signal_struct, nsproxy, THREAD_INFO_IN_TASK, BTF]
aliases: [task_struct 深度拆解, Linux 进程描述符, 进程控制块 PCB, task_struct 字段分组]
---

# 02 进程描述符 task_struct 深度拆解

**摘要：**

在上一篇文章里，我们把进程拆成了资源容器与执行流两半，也认识了两者的聚合点 `task_struct`，今天这篇文章就沿着这个聚合点继续往下走，逐组拆开它的字段、共享边界与生命周期。文章先回到 Unix 的静态进程表，解释 Linux 为什么选择动态分配加指针外移的布局，以及热字段聚簇、缓存行与配置项如何决定这个结构体的大小；随后沿着身份、凭证、调度、地址空间、文件、信号、家族关系与内核栈这几条线，说明 `pid` 与 `tgid`、`cred` 的不可变替换、三套优先级、三套调度实体、`mm_users` 与 `mm_count` 两级引用计数、`THREAD_INFO_IN_TASK` 这些设计各自解决了什么问题；最后落到 `dup_task_struct()`、`copy_thread()`、僵尸进程的回收成本，以及字段布局不是稳定 ABI、并发读取需要锁或 RCU 保护这些工程边界。读完之后，你应当能沿着 `mm`、`files`、`signal` 与 `cred` 这几条指针链，独立判断一个字段归谁共享、由谁释放、在什么时候会被替换，并把这份理解带回日常的排障现场。

## 从静态进程表到动态描述符：task_struct 为什么长成这样

在 [[Linux/进程与调度/01 进程的本质——从程序到进程，操作系统在背后做了什么|上一篇文章]] 中，我为你详细讲解了进程的双重身份，也把 `task_struct` 比作内核手里的一本账；今天我们就翻开这本账，看看它的目录是按什么逻辑排出来的。在 [[Linux/进程与调度/00 专栏导览|专栏导览]] 里排好的学习路径中，这一篇接在进程的本质之后，专门负责把这本账本拆开。

不过在翻字段之前，我想先带你回到 1970 年代的 Unix，看看进程控制块为什么从一块定长数组变成了一块动态分配、指针四出的结构体。

在早期的 Unix 内核里，进程表是一块在编译期就定好长度的全局数组 `proc[]`，长度由常量 `NPROC` 决定，数组的每个元素是一个 `struct proc`，进程的全部状态都平铺在这块内存里。

这种布局有一个很讨巧的地方：PID 直接就是数组下标，`proc[pid]` 一次索引就能找到进程，查找、权限检查与调试都省掉了哈希或链表的开销，代价则是进程数量被 `NPROC` 钉死，一旦 `fork()` 撞上上限就只能返回 `EAGAIN`，而且每个槽位无论进程是否活跃都占着固定的内存。

Linux 从 0.01 开始就走了另一条路：进程控制块动态分配、用指针互相连接，进程数量因此只受内存限制，`pid_max` 反而退化成一个独立的编号策略上限，进程退出后这块内存也能立刻还给 slab 分配器。

动态分配只是第一步，更关键的变化是字段外移：文件描述符表、地址空间、信号处置表、凭证、命名空间这些被多个进程共享概率很高的对象，都被拆成独立的结构体，`task_struct` 只保留一个指针。

指针化让共享变得非常廉价，两个执行流要共享文件表，只要让各自的 `files` 指向同一个 `files_struct` 并把引用计数加一，不必复制上千字节的数据；后来 `clone()` 那一整套 `CLONE_*` 标志，本质上就是在选择哪些指针继续共享、哪些复制一份。

代价也随之而来：每次访问共享对象都要多一次解引用，而且对象的生命周期不再由单个进程决定，引用计数、不可变替换与细粒度锁这些复杂度，全都从字段外移的那一天开始累积。按用途粗分，这两百多个字段可以归成状态调度、身份凭证、家族关系、地址空间、文件系统视图、信号、命名空间、内核栈与计量安全九组，后文就沿着这条线索展开。

到 Linux 6.x，定义在 `include/linux/sched.h` 里的 `task_struct` 已经有两百多个字段、展开接近七百行，调度、内存、文件、信号、安全、cgroup、审计、perf、io_uring 与 rseq 都把它当作挂载点，每新增一个需要按执行流保存状态的子系统，账本上就多出一行。

你可以直接在机器上看到每个任务实际占用的结构体对象大小与内核栈大小。

```bash
$ sudo awk '$1 == "task_struct" || $1 == "thread_stack" {print $1, $2, $3, $4}' /proc/slabinfo
task_struct 1127 1344 7040
thread_stack 1120 1280 16384
```

上面四列分别是对象名、活跃对象数、总对象数与单个对象字节数，这里一个 `task_struct` 占 7040 字节、一个内核栈占 16384 字节，两者相加超过 20 KB；这两个数字会随内核配置变化，开启更多调试、安全或 CPU 特性之后结构体还会继续膨胀，所以不要把某个版本的数值当成常量。`task_struct` 由独立的 `task_struct_cachep` 缓存分配，x86 还会通过 `arch_task_struct_size` 把 FPU 状态与栈保护等架构相关字段算进对象大小，因此同一个内核版本在不同架构上的数值也不相同。

把两百多个字段平铺在一块近 7 KB 的内存里，最直接的代价是缓存效率：调度器在每个时间片里只关心 `__state`、`on_cpu`、`on_rq`、`prio` 与 `se`，如果这些字段散落在不同缓存行，一次调度就要多搬好几条缓存行。

内核的做法是把热字段聚簇在结构体前部，把冷字段与配置相关的字段放到尾部，并用 `randomized_struct_fields_start` 与 `randomized_struct_fields_end` 两个标记把一段布局交给 `CONFIG_RANDSTRUCT` 插件随机化，以牺牲一点缓存局部性换取攻击者难以猜测字段偏移。这种排布不是随手为之，`__state`、`stack`、`usage` 与 `on_cpu` 都落在结构体开头附近，调度器在一次 `schedule()` 里读到的字段大多集中在少数几个缓存行里。

```c
/* include/linux/sched.h，6.x，大幅删减，仅保留主干 */
struct task_struct {
    struct thread_info thread_info;   /* THREAD_INFO_IN_TASK 开启时内嵌 */
    unsigned int __state;             /* 位掩码，不是枚举 */
    void *stack;                      /* 内核栈基址 */
    refcount_t usage;                 /* task_struct 自身引用计数 */
    int on_cpu;                       /* 此刻是否正在某个 CPU 上运行 */
    int on_rq;                        /* 是否挂在运行队列上 */
    int prio;                         /* 生效优先级，可被 PI 临时提升 */
    int static_prio;                  /* nice 值映射出的静态优先级 */
    int normal_prio;                  /* 按调度策略折算后的常规优先级 */
    struct sched_entity se;           /* CFS/EEVDF 调度实体，内嵌 */
    struct sched_rt_entity rt;        /* 实时调度实体，内嵌 */
    struct sched_dl_entity dl;        /* 截止期调度实体，内嵌 */
    const struct sched_class *sched_class;
    /* ...随配置变化的字段区... */
    struct mm_struct *mm;
    struct mm_struct *active_mm;
    struct files_struct *files;
    struct fs_struct *fs;
    struct signal_struct *signal;
    struct sighand_struct *sighand;
    const struct cred __rcu *cred;
    struct nsproxy *nsproxy;
    /* ...两百多个字段的其余部分... */
};
```

这段节选只保留了与后文直接相关的字段，但已经能看出三条规律：调度所需的字段被放在最前面，地址空间、文件与信号这些大对象只留指针，而 `sched_entity`、`sched_rt_entity` 与 `sched_dl_entity` 三个调度实体是内嵌而不是按需分配。

内嵌的好处是调度路径上零分配：调度器把任务入队、出队，或者从红黑树节点反查所属任务时，`container_of()` 一次指针减法就能回到 `task_struct`，不会在持锁路径上触发内存分配或睡眠。

代价是每个任务都要为三种调度策略预留实体空间，一个只用 CFS 的普通进程也占着 `rt` 与 `dl`；不过与一次调度路径上的分配风险相比，这笔固定内存开销是划算的。

把 `task_struct` 与它指向的卫星结构画成一张关系图，共享与私有的边界就很清楚了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    TS["task_struct（每个执行流一份）"]
    subgraph PRIV["执行流私有"]
        SE["sched_entity / rt / dl"]
        TH["thread_struct 寄存器现场"]
        ST["内核栈 stack（16KB）"]
        PEND["pending 私有待处理信号"]
    end
    subgraph SHR["线程组可共享"]
        SG["signal_struct（RLIMIT 与统计）"]
        SH["sighand_struct（信号处置表）"]
        MM["mm_struct（CLONE_VM）"]
        FL["files_struct（CLONE_FILES）"]
        FS["fs_struct（CLONE_FS）"]
    end
    TS --> PRIV
    TS --> SHR
    TS --> CR["cred（不可变凭证）"]
    TS --> NS["nsproxy（命名空间集合）"]
    TS --> PAR["real_parent / parent / children"]

    classDef core fill:#ff79c6,stroke:#ff79c6,color:#282a36
    classDef priv fill:#ffb86c,stroke:#ffb86c,color:#282a36
    classDef shared fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    class TS core
    class SE,TH,ST,PEND priv
    class SG,SH,MM,FL,FS,CR,NS,PAR shared
```

图 1 task_struct 与卫星结构的共享边界。如上图所示，橙色节点是每个执行流独享的物理现场，蓝色节点是线程组内可以共享的资源容器，绿色节点是 `cred` 与 `nsproxy` 这类按需替换的视图对象；一个多线程进程的多个 `task_struct` 指向同一批结构，而一个普通进程连这些结构也各自一份。

需要强调的是，图中哪些结构共享、哪些复制并不是写死在代码里的，而是由创建进程时的 `CLONE_*` 标志决定，这一点我们在讲 `fork` 与线程时还会反复回到。

## 身份、凭证与视图：pid、cred 与 nsproxy

骨架之后，我们先看身份字段，因为内核与用户态对「这个进程是谁」的理解，在 `pid` 与 `tgid` 这两个字段上就已经分叉了。

每个 `task_struct` 都有 `pid` 与 `tgid` 两个编号字段，其中 `pid` 是内核内部的执行流编号，在同一个线程组内唯一，而 `tgid`（Thread Group ID）是线程组编号，组内所有执行流共享同一个值。

对单线程进程，两者相等；对多线程进程，主线程的 `pid` 等于 `tgid`，其余线程各有自己的 `pid` 但共享同一个 `tgid`；用户态调用 `getpid()` 拿到的其实是 `tgid`，`gettid()` 拿到的才是内核的 `pid`。

这个错位带来一个直接后果：`kill(pid, sig)` 默认把参数当作 `tgid` 来查找整个线程组，而要给某个线程单独发信号必须使用 `tgkill(tgid, tid, sig)`，`/proc/[pid]/task/[tid]` 目录与 `ps -L` 展示的也正是这些独立执行流。

编号背后还有一层 `struct pid`：它通过 `upid` 数组记录同一个进程在每一层 PID 命名空间里的号码，再以 `PIDTYPE_PID`、`PIDTYPE_TGID`、`PIDTYPE_PGID` 与 `PIDTYPE_SID` 四种角色挂进 `pid_hash`，`kill` 与 `/proc` 都是先用当前命名空间里的虚拟号码找到 `struct pid`，再按角色取出目标 `task_struct`。`struct pid` 自身也有引用计数，任务持有 `thread_pid`，进程组与会话的 `struct pid` 则被 `pid_hash` 与各任务共同引用，只有所有引用都释放之后这个号码才会真正回到分配器。

`comm` 是另一个经常被低估的身份字段，它是一个长度 16 字节的字符数组，去掉结尾的 `\0` 之后最多容纳 15 个字符，`ps` 的 `COMMAND` 列、`/proc/[pid]/comm` 与内核日志里的进程名都来自它。

```bash
$ sleep 300 &
[1] 12345
$ cat /proc/12345/comm
sleep
$ grep -E '^(Name|Tgid|Pid|Threads):' /proc/12345/status
Name:   sleep
Tgid:   12345
Pid:    12345
Threads:        1
```

上面这段输出里的 `Name` 就是 `comm` 的内容，`Tgid` 与 `Pid` 相等说明它此时还是单线程；一旦程序创建了线程，`Threads` 会变大，`/proc/[pid]/task` 下会出现多个以 `tid` 命名的子目录，每个子目录里的 `comm` 才是那个线程自己的名字。

15 个字符在今天显得很局促，Java 的 `pool-1-thread-10` 与 `pool-1-thread-11` 都会被截断成同一个前缀 `pool-1-thread-1`，排查线程问题时只看 `comm` 会把两个线程混为一谈，`prctl(PR_SET_NAME)` 与 `pthread_setname_np()` 虽然可以改名，但只能改这 16 个字节，完整命令行需要去读 `/proc/[pid]/cmdline`。

`comm` 的写入由 `set_task_comm()` 在 `task_lock` 保护下完成，读取方在 `/proc` 里看到的是加锁拷贝出来的快照，这也是为什么改线程名之后旧名字可能还会短暂出现在某些日志里。

真正决定一个进程能做什么的字段是 `cred`，它从 2.6.29 开始从 `task_struct` 里拆出来成为一个独立的、按引用计数管理的不可变对象，`task_struct` 里保留 `real_cred` 与 `cred` 两个指针。

```c
/* include/linux/cred.h，节选简化 */
struct cred {
    atomic_long_t usage;              /* 引用计数，多个任务可共享 */
    kuid_t uid, gid, suid, sgid;      /* 真实与保存 ID */
    kuid_t euid, egid, fsuid, fsgid;  /* 有效与文件系统 ID */
    kernel_cap_t cap_inheritable, cap_permitted, cap_effective;
    kernel_cap_t cap_bset, cap_ambient; /* 包围集与 ambient 集 */
    struct user_struct *user;
    struct user_namespace *user_ns;
    struct group_info *group_info;
    void *security;                   /* LSM 私有数据，SELinux 标签在此 */
};
```

`real_cred` 记录进程的客观凭证，`cred` 记录当前生效的主观凭证，绝大多数权限检查读的是 `cred`；内核里的 `override_creds()` 可以临时把 `cred` 换成另一份凭证，而 `real_cred` 保持不动，`revert_creds()` 再把主观凭证换回来，NFS 与 io_uring 这类需要以调用者身份做事的路径会用到这套机制。

凭证的设计要点是只读：修改凭证不是就地改写，而是调用 `prepare_creds()` 复制一份、改完之后用 `commit_creds()` 原子地替换指针，旧凭证在引用计数归零后经 RCU 释放。

```c
/* kernel/cred.c，大幅简化：不可变对象的复制与替换 */
const struct cred *prepare_creds(void)
{
    struct cred *new = kmem_cache_alloc(cred_jar, GFP_KERNEL);
    if (!new)
        return NULL;
    memcpy(new, current->cred, sizeof(struct cred));
    refcount_set(&new->usage, 1);
    return new;
}

int commit_creds(struct cred *new)
{
    struct task_struct *task = current;
    const struct cred *old = task->real_cred;

    rcu_assign_pointer(task->real_cred, new);  /* 先换客观凭证 */
    rcu_assign_pointer(task->cred, new);       /* 再换主观凭证 */
    put_cred(old);                             /* 旧凭证引用计数减一 */
    return 0;
}
```

上面两段代码展示了「复制、修改、原子替换」的固定套路，收益是读路径完全无锁：权限检查在 `rcu_read_lock()` 里直接读 `current->cred`，不需要任何互斥锁，因为凭证对象本身不会被原地修改；代价是修改路径多了一次分配与一次 RCU 宽限期，`setuid()` 这类系统调用在内存紧张时可能因为分配失败而返回 `ENOMEM`。`setuid()` 这类调用不只改 `euid`，它还会按规则清空 permitted 与 effective 能力、调整 dumpable 与 ptrace 权限，`commit_creds()` 里对 `user_struct` 与 `ucounts` 的计数变化也要一起结算。

`struct cred` 里有四个 UID 字段，它们的语义差异是 Unix 权限模型里最容易混淆的部分：`uid` 是真实用户 ID，`euid` 是有效用户 ID，也是权限检查的实际依据，`suid` 是保存的设置用户 ID，`fsuid` 则专门用于文件系统访问检查。

`fsuid` 的独立性来自历史需求，进程有时需要临时以另一个身份访问文件、同时保留 `euid` 带来的特权，`setfsuid()` 因此存在，普通程序里它通常等于 `euid`；同样的一组字段还有对应的四个 GID，它们与附加组列表共同决定文件访问权限。

Capabilities 把 root 的特权拆成了几十个细粒度能力，`struct cred` 里保存的不是一个集合而是五个：`cap_permitted` 是进程可以使用的能力上限，`cap_effective` 是当前生效、检查时真正看的那一组，`cap_inheritable` 是可以通过 `execve()` 传给后继程序的那一组。

`cap_bset` 是包围集（bounding set），它给进程的能力封了天花板，即使执行 setuid root 程序也无法突破，`prctl(PR_CAPBSET_DROP)` 丢掉一个能力之后不能靠 `execve()` 拿回来；`cap_ambient` 是 4.3 引入的 ambient 集，让非特权程序把能力跨 `execve()` 带过去，前提是它同时出现在 permitted 与 inheritable 里且没有被 setuid 位清掉。

这套模型最大的问题是 `CAP_SYS_ADMIN` 把几十种互不相关的操作捆在一个位里，授予它几乎等同于授予 root，容器安全领域围绕能力裁剪的讨论大多源于此；对 `task_struct` 来说，这些能力位与 `no_new_privs` 标记一起，决定了 `execve()` 时新程序能拿到多少权限。`PR_SET_NO_NEW_PRIVS` 一旦置位就不可撤销并跨 `fork()`、`execve()` 继承，它不减少当前已持有的权限，只是保证后续 `execve()` 不会因为 setuid 位或文件能力获得新的特权，容器在安装 seccomp 过滤器前通常会先设置这个标记。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["当前 cred（只读共享）"] -->|"prepare_creds() 复制"| B["新 cred：usage=1"]
    B -->|"修改 uid / euid / cap_*"| C["新 cred（待提交）"]
    C -->|"commit_creds()"| D["rcu_assign_pointer(task->cred, new)"]
    D --> E["put_cred(old)：引用归零后经 RCU 释放"]
    F["读路径：current_cred()"] -.->|"无锁读，看到旧值或新值"| A
    F -.-> D

    classDef old fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef new fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef swap fill:#ff79c6,stroke:#ff79c6,color:#282a36
    class A,F old
    class B,C new
    class D,E swap
```

图 2 不可变凭证的复制与替换。从上图不难看出，修改路径上的分配与替换只发生在调用者自己身上，读路径通过 RCU 看到的是某个完整的旧凭证或者新凭证，绝不会读到改了一半的字段。

与凭证同属「视图对象」的是 `nsproxy`，它把进程所属的各类命名空间指针聚合成一个结构体，里面挂着 `mnt_ns`、`uts_ns`、`ipc_ns`、`pid_ns_for_children`、`net_ns`、`time_ns` 与 `cgroup_ns`。

把这些指针单独聚合成一个对象，是为了让切换命名空间变成一个原子动作：如果这些字段散落在 `task_struct` 里，一次切换多个命名空间的中途就会露出混合视图，而 `nsproxy` 和 `cred` 一样采用复制替换，`copy_namespaces()` 要么共享父进程的 `nsproxy`，要么在创建了新的命名空间后组装一个新的 `nsproxy`。

`setns()` 通过 `/proc/[pid]/ns/*` 的文件描述符加入已有命名空间，`unshare()` 则给调用者创建新命名空间；但 PID 命名空间有个特殊的约束：调用者自己不能通过 `setns()` 或 `unshare(CLONE_NEWPID)` 立刻改变自己的 PID，新命名空间只写进 `pid_ns_for_children`，由之后创建的子进程生效，所以容器里的 PID 1 必须是在新命名空间里诞生的那个进程。`CLONE_NEWUSER` 不能与 `CLONE_FS` 同时使用，因为共享文件系统上下文会绕过用户命名空间对文件权限的隔离；创建用户命名空间之后进程会获得该命名空间内的全部能力，但在父命名空间里仍然只是普通用户。

`seccomp` 字段也是按执行流挂载的视图，它保存 `struct seccomp`，包含过滤模式、过滤器链表与计数；过滤器一旦安装就无法移除，只能继续叠加更严格的过滤，`fork()` 之后子进程继承同一组过滤器，`execve()` 也不会清除它们，`no_new_privs` 标记则是很多容器运行时在安装过滤器之前必须先置位的安全前提。

## 状态与调度：位掩码、三套优先级与三套调度实体

身份和权限解决的是「它是谁」，接下来的 `__state`、优先级与调度实体解决的是「它现在能不能跑、该什么时候跑」。

初学者常以为进程状态是一个取值唯一的枚举变量，而 Linux 的 `__state` 是一个 `unsigned int` 位掩码，多个状态位可以同时置位，这样设计的好处是新状态可以叠加在旧状态上，而不必改动所有判断旧状态的代码。

```c
/* include/linux/sched.h，节选 */
#define TASK_RUNNING            0x00000000
#define TASK_INTERRUPTIBLE      0x00000001
#define TASK_UNINTERRUPTIBLE    0x00000002
#define __TASK_STOPPED          0x00000004
#define __TASK_TRACED           0x00000008
#define TASK_PARKED             0x00000040
#define TASK_DEAD               0x00000080
#define TASK_WAKEKILL           0x00000100
#define TASK_NOLOAD             0x00000400
#define TASK_NEW                0x00000800
#define TASK_FREEZABLE          0x00002000
#define TASK_KILLABLE           (TASK_WAKEKILL | TASK_UNINTERRUPTIBLE)
#define TASK_IDLE               (TASK_UNINTERRUPTIBLE | TASK_NOLOAD)
#define TASK_REPORT             (TASK_RUNNING | TASK_INTERRUPTIBLE | \
                                 TASK_UNINTERRUPTIBLE | __TASK_STOPPED | \
                                 __TASK_TRACED | TASK_PARKED | TASK_DEAD)
```

这段宏定义里最需要记住的是 `TASK_RUNNING` 的值为零，这意味着它不占任何位，判断一个任务是否在睡觉不能拿位运算去猜，而应该使用 `task_is_running()` 之类的辅助函数；另一个关键点是 `TASK_KILLABLE` 与 `TASK_IDLE` 并不是新状态，而是把附加位叠加在 `TASK_UNINTERRUPTIBLE` 上组合出来的语义。

`TASK_KILLABLE` 的动机很具体：不可中断睡眠的进程连 `SIGKILL` 都杀不掉，在磁盘或网络卡死时只能等系统恢复，2.6.25 引入的 `TASK_KILLABLE` 让进程仍然不响应普通信号，却能被致命信号唤醒，内核里许多等待 I/O 的路径因此改成了可被杀死的睡眠。

`TASK_IDLE` 是 4.14 引入的组合状态，它在不可中断睡眠之上再叠加 `TASK_NOLOAD`，让这类睡眠不参与系统负载均值的计算；`TASK_NEW` 用于刚创建、还没入队的任务，`TASK_PARKED` 用于被 park 的内核线程，较新的内核还给冻结器加了 `TASK_FREEZABLE`，这些位共同构成了内核里可组合的睡眠语义。

`/proc/[pid]/status` 里那个单字符状态码并不是直接读 `__state` 得到的，内核用 `TASK_REPORT` 掩码把可报告的位筛出来，再通过 `task_state_index()` 映射成 `R`、`S`、`D`、`T`、`t`、`X`、`Z`、`P`、`I` 这些字符，僵尸状态的 `Z` 更多取决于 `exit_state` 而不是 `__state`。`TASK_REPORT` 不包含 `TASK_IDLE` 所需的 `NOLOAD` 位，所以内核另外定义了 `TASK_REPORT_IDLE`，让 `TASK_IDLE` 在 `/proc` 里显示成 `I` 而不是 `D`；`task_state_index()` 在把位掩码映射成下标时，还会结合 `exit_state` 与 `TASK_REPORT_IDLE` 处理僵尸与空闲状态。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["__state 位掩码"] --> B["TASK_REPORT 过滤"]
    B --> C["0x0000 → R 运行或可运行"]
    B --> D["0x0001 → S 可中断睡眠"]
    B --> E["0x0002 → D 不可中断睡眠"]
    B --> F["0x0002 + 0x0100 → D 但可被 SIGKILL 唤醒"]
    B --> G["0x0002 + 0x0400 → I 空闲睡眠"]
    B --> H["0x0004 / 0x0008 → T / t 停止或跟踪"]
    B --> I["0x0040 → P 已 park"]
    B --> J["0x0080 → X 已死；僵尸 Z 取决于 exit_state"]
    K["5.14 之前字段名为 state"] -.->|"重命名"| A

    classDef state fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef char fill:#50fa7b,stroke:#50fa7b,color:#282a36
    class A,B,K state
    class C,D,E,F,G,H,I,J char
```

图 3 位掩码到 /proc 状态字符的映射。如上图所示，同一个 `D` 字符背后可能是普通不可中断睡眠，也可能是叠加了 `WAKEKILL` 的 `TASK_KILLABLE`，仅凭 `ps` 的状态列无法区分这两种情况。

这个字段在 5.14 之前叫作 `state`，5.14 改名成 `__state` 是为了让所有裸读都显式经过 `task_state()` 或 `READ_ONCE()` 这类访问器，提醒读者这个值会在别的 CPU 上被并发修改；内核修改状态时用 `set_current_state()` 配合内存屏障，等待队列里如果先检查条件再设状态、中间漏了屏障，就会错过一次唤醒，这类丢唤醒的 bug 在驱动代码里非常常见。

调度决策真正比较的优先级有三套，`task_struct` 里的 `static_prio`、`normal_prio` 与 `prio` 分别承担用户设定、策略折算与实际生效三个角色。

| 字段 | 取值范围 | 来源与修改者 | 作用 |
| :--- | :--- | :--- | :--- |
| `static_prio` | 100–139 | nice 值加 120，`nice()` 与 `setpriority()` 修改 | 保存用户设定的静态优先级 |
| `normal_prio` | 0–139 | 按策略折算，实时任务映射到 0–99，截止期任务为 -1 | 不考虑优先级继承时的应得优先级 |
| `prio` | 0–139 | 取自 `normal_prio`，可被 `rt_mutex_setprio()` 提升 | 调度器实际比较的生效优先级 |
| `rt_priority` | 1–99 | `sched_setscheduler()` 设置 | 实时策略内部的优先级，数值越大越高 |
| `policy` | 枚举 | `sched_setscheduler()` 设置 | 选择调度类，如 `SCHED_NORMAL`、`SCHED_FIFO`、`SCHED_DEADLINE` |

这张表里最容易混淆的是 `normal_prio` 与 `prio` 的区别：前两者通常相等，但当一个高优先级任务因为锁被低优先级任务持有而阻塞时，内核会沿着 `rt_mutex` 的等待链把持有者的 `prio` 临时提升到等待者的水平，这就是优先级继承（Priority Inheritance，PI），而 `normal_prio` 保持不变，等锁释放后再把 `prio` 恢复回去。优先级继承的链条由 `task_struct` 里的 `pi_lock` 与 `pi_waiters` 红黑树维护，一次 `rt_mutex` 加锁可能沿等待链把多个持有者的 `prio` 一起抬高，解锁时再按 `normal_prio` 恢复，这也是 `prio` 与 `normal_prio` 必须分开存放的原因。

优先级数值越小代表优先级越高，普通任务的 `static_prio` 范围是 100 到 139，对应 nice 值 -20 到 19；实时任务的 `rt_priority` 是 1 到 99，折算出的 `normal_prio` 落在 0 到 99 之间，截止期调度（`SCHED_DEADLINE`）的优先级最低，取 `MAX_DL_PRIO - 1` 也就是 -1。

普通任务的权重由 nice 值通过一张 40 项的映射表换算，nice 为 0 时 `load.weight` 是 1024，nice 每降低一级权重约乘 1.25，nice 每升高一级权重约乘 0.8，因此从 nice 0 调到 -5 得到的时间份额提升，要远大于从 nice 10 调到 5 的同等跨度。

CFS 把「按权重分配 CPU」这个比例问题转化成了「每次挑虚拟运行时间最小的任务」：`vruntime` 的累加速度与权重成反比，权重越大，同样的物理运行时间累加出的 `vruntime` 越少，任务在红黑树里排得越靠前，被调度到的机会就越多。`vruntime` 用 64 位无符号数记录，选择最小 `vruntime` 的任务只需要一次红黑树最左节点查找，代价是 O(log n) 的入队与出队，而 EEVDF 又在这个基础上用 `deadline` 与 `slice` 让调度判据兼顾权重与延迟。

**调度器并不直接认识进程，它只认识 `sched_entity`，而 `task_struct` 用内嵌的方式把调度实体与进程绑定在同一个对象里。** `se`、`rt` 与 `dl` 三个实体分别对应 CFS、实时调度与截止期调度，一个任务在任一时刻只会挂在其中一个调度类的队列上，`sched_class` 指针决定了 `pick_next_task()` 在分派时把它交给谁。

```c
/* include/linux/sched.h，调度实体节选 */
struct sched_entity {
    struct load_weight load;      /* 权重，由 static_prio 查表得到 */
    struct rb_node run_node;      /* 挂进 cfs_rq 红黑树的节点 */
    struct list_head group_node;
    unsigned int on_rq;
    u64 exec_start;
    u64 sum_exec_runtime;
    u64 vruntime;                 /* 虚拟运行时间，CFS 的核心量 */
    u64 vlag;                     /* EEVDF 引入的滞后量 */
    u64 deadline;                 /* EEVDF 引入的虚拟截止期 */
    unsigned int slice;           /* EEVDF 的时间片 */
    /* ... */
};
```

这段结构体在 6.6 的 EEVDF 调度器里仍然叫 `sched_entity`，但调度判据从「`vruntime` 最小」扩展成了「虚拟截止期最早」，`vlag`、`deadline` 与 `slice` 就是为此新增的字段；对 `task_struct` 的布局来说，这次调度算法换代几乎没有改动，变化的只是同一个内嵌实体里的几个数字，这段演进我在 [[Linux/进程与调度/08 调度器演进——从 O(n)、O(1) 到 CFS 与 EEVDF|调度器演进]] 那一篇里会完整展开。

6.12 引入 `sched_ext` 之后，定义了 `CONFIG_SCHED_CLASS_EXT` 的内核又在 `task_struct` 里加了 `scx` 字段，这也说明前面那条规律：只要调度模型有新的按任务状态，账本上就会多一行，结构体的大小与布局始终跟着内核配置走。

除实体之外，队列状态与执行状态还靠几个标志位区分，`on_rq` 表示任务是否挂在运行队列上，它的取值不是简单的布尔值，而是 `TASK_ON_RQ_QUEUED` 与 `TASK_ON_RQ_MIGRATING` 两个状态，`on_cpu` 则表示任务此刻是否真的正在某个 CPU 上执行。`sched_class` 指针把任务交给某一个调度类，内核按 `stop`、`deadline`、`realtime`、`fair`、`idle` 的固定顺序从高到低挑选可运行任务，一个任务同一时刻只属于其中一个类。

一个任务在运行队列上不等于它正在运行，它可能排在红黑树里等 CPU；而正在 CPU 上执行的任务通常处于 `TASK_ON_RQ_QUEUED` 状态，只是在 `schedule()` 里被标记为当前任务，真正把两个概念混同会在阅读调度代码时产生大量误解。`on_cpu` 的置位与清除配合 `smp_store_release()` 与 `smp_cond_load_acquire()`，让迁移代码在不持运行队列锁的情况下也能安全等待一个任务离开 CPU，这种 acquire/release 配对是理解 `task_struct` 并发访问的一个典型例子。

CPU 亲和性由 `cpus_mask` 与 `nr_cpus_allowed` 两个字段描述，`sched_setaffinity()` 修改它们时会触发迁移；任务迁移过程中 `on_rq` 会短暂进入 `TASK_ON_RQ_MIGRATING`，调度器用这个状态防止另一个 CPU 同时把它从队列里摘走。

优先级、状态与调度实体之外，`task_struct` 里还有统计与上下文切换计数：`nvcsw` 与 `nivcsw` 分别记录自愿与非自愿上下文切换次数，`utime`、`stime` 与 `gtime` 记录每个执行流在用户态、内核态与虚拟化客户机里消耗的时间，线程组的汇总值则保存在共享的 `signal_struct` 里。

用户态通过 `/proc/[pid]/status` 的 `voluntary_ctxt_switches` 与 `nonvoluntary_ctxt_switches` 看到前两个计数，它们能区分「进程在等 I/O」与「进程被 CPU 竞争抢走」这两种完全不同的瓶颈，而 `utime` 与 `stime` 只在时钟中断或上下文切换时结算，读取到的值天然带一点滞后。

写到这里，`task_struct` 的调度部分就串起来了：`__state` 决定任务是否可运行，`prio` 决定它在队列里的位置，`sched_class` 决定它归哪个调度类管，调度实体记录它在队列里的具体节点，而 `on_rq` 与 `on_cpu` 决定它此刻在队列里还是在 CPU 上；接下来我们把视线从 CPU 转向内存，看看 `mm` 与 `active_mm` 如何支撑进程的地址空间。

## 地址空间与内核线程：mm、active_mm 与两级引用计数

`task_struct.mm` 指向本进程的地址空间描述符 `mm_struct`，它保存页全局目录、内存区域集合与一堆虚拟内存统计量，而 `active_mm` 表示这个执行流此刻实际装载在 CPU 上的地址空间，两者在普通用户进程里指向同一个对象。

```c
/* include/linux/mm_types.h，节选简化 */
struct mm_struct {
    struct {
        struct maple_tree mm_mt;        /* 6.1 起用 maple tree 管理 VMA */
        unsigned long mmap_base;        /* mmap 区域的起始地址 */
        unsigned long start_code, end_code;
        unsigned long start_brk, brk, start_stack;
        pgd_t *pgd;                     /* 页全局目录 */
        atomic_t mm_users;              /* 使用该地址空间的执行流数 */
        atomic_t mm_count;              /* 结构体本身被引用的次数 */
        int map_count;                  /* VMA 数量 */
        unsigned long total_vm, locked_vm, pinned_vm;
        unsigned long data_vm, exec_vm, stack_vm;
        struct percpu_counter rss_stat[NR_MM_COUNTERS];
        unsigned long pgtables_bytes;   /* 页表本身占用的内存 */
        spinlock_t page_table_lock;
        struct rw_semaphore mmap_lock;  /* 保护 VMA 与地址空间布局 */
        struct arch_mm_context context; /* x86 上保存 CR3 与 PCID */
    } __randomize_layout;
};
```

这段节选里最值得记住的是三级结构：`pgd` 指向页表树的根，`mm_mt` 管的是虚拟地址区间也就是 VMA，`rss_stat` 与 `pgtables_bytes` 管的是记账；6.1 之前 VMA 用红黑树 `mm_rb` 组织，换成 maple tree 之后区间查询与 `mprotect()`、`munmap()` 这类跨越多段地址的操作效率更高，而任何依赖 `mm_rb` 字段名的外部模块在跨 6.1 时都会失效。`pgd` 由 `pgd_alloc()` 从页分配器取整页，`context` 在 x86 上保存 CR3 与 PCID 相关状态，有了 PCID 之后切换地址空间不必把整个 TLB 刷空，但不同进程的工作集仍然会在缓存里互相挤占。

页表根、VMA 树与统计量都放在 `mm_struct` 里，因为它们描述的是整个地址空间，而不是某一条执行流；同一个地址空间内多个线程各自有独立的寄存器现场与内核栈，但它们看到同一棵树、同一份页表、同一批 RSS 计数。

`mm_struct` 里的两个引用计数是理解 Linux 内存管理的关键，`mm_users` 记录有多少个执行流在用这个地址空间，`mm_count` 记录这个结构体本身还被多少个地方引用。

| 计数 | 语义 | 典型增加者 | 归零时发生什么 |
| :--- | :--- | :--- | :--- |
| `mm_users` | 使用该地址空间的执行流数量 | `fork()`、`clone(CLONE_VM)`、`mmget()` | 拆 VMA、释放页表、关闭文件映射 |
| `mm_count` | 对 `mm_struct` 结构体本身的引用数 | `mmgrab()`、`active_mm` 借用 | 把 `mm_struct` 外壳还给 slab 分配器 |

**`mm_users` 决定地址空间里的内容还能不能用，`mm_count` 决定这个结构体的外壳还能不能释放。** 当最后一个用户进程退出、`mm_users` 归零时，内核调用 `__mmput()` 把页表与 VMA 拆掉，但如果此刻还有内核线程把它当作 `active_mm` 借用，`mm_count` 仍然大于零，`mm_struct` 的外壳就必须继续留在内存里，直到借用方调用 `mmdrop()`。

```c
/* include/linux/mm.h 与 kernel/fork.c，大幅简化 */
static inline void mmget(struct mm_struct *mm)
{
    atomic_inc(&mm->mm_users);     /* 多一个使用者 */
}

static inline void mmgrab(struct mm_struct *mm)
{
    atomic_inc(&mm->mm_count);     /* 多一个结构体引用 */
}

void mmput(struct mm_struct *mm)
{
    if (atomic_dec_and_test(&mm->mm_users)) {
        __mmput(mm);               /* 释放 VMA、页表与文件映射 */
        mmdrop(mm);                /* 再减一次 mm_count */
    }
}
```

上面这段代码把两级计数的分工写得很直白：`mmget()` 只关心「还有没有人用」，`mmgrab()` 只关心「结构体还被谁拿着」，`mmput()` 在用户数归零时先拆内容，再通过 `mmdrop()` 释放外壳；`fork()` 创建新地址空间时调用 `dup_mm()`，新 `mm_struct` 初始的 `mm_users` 与 `mm_count` 都为 1，而 `clone(CLONE_VM)` 创建线程时只是对同一个 `mm_struct` 再调一次 `mmget()`。

内核线程的特殊之处在于它没有用户态地址空间，`task_struct.mm` 为 `NULL`，但它又必须参与上下文切换，而切换地址空间要写 CR3、刷新 TLB，这些都是昂贵的动作。内核线程在 `task_struct.flags` 里带 `PF_KTHREAD` 标志，绝大多数由 PID 2 的 `kthreadd` 派生，`ps` 里名字带方括号的 `[kworker/0:1]`、`[kswapd0]` 与 `[jbd2/sda1-8]` 都属于这一类，它们没有用户态 `argv`，也不能被普通用户信号杀死。

Linux 的解法是让内核线程借用上一个被切走的用户进程的地址空间：`active_mm` 指向那个 `mm_struct`，切换时通过 `mmgrab()` 增加 `mm_count`，然后直接沿用已经装载的页表，内核线程永远不会访问用户态地址，页表里映射了什么对它并没有影响。

**内核线程之所以能在没有用户地址空间的情况下参与调度，靠的正是 `active_mm` 这套懒 TLB 借用机制。** 它把上下文切换里最昂贵的一步省掉了，代价是内核线程会短暂地让某个用户进程的 `mm_struct` 无法彻底释放，分析内存占用时偶尔会看到这种「外壳泄漏」的假象。`enter_lazy_tlb()` 是内核给架构留的钩子，x86 上它只需要记录当前处于 lazy TLB 模式，真正要切换回用户地址空间时再按需刷新；这套机制也让内核线程在被换下时把借用的 `mm` 归还，而不是永久占住它。

```c
/* kernel/sched/core.c，大幅简化：切换到内核线程时的地址空间借用 */
static __always_inline struct rq *
context_switch(struct rq *rq, struct task_struct *prev,
               struct task_struct *next, struct rq_flags *rf)
{
    if (!next->mm) {                           /* 目标是内核线程 */
        next->active_mm = prev->active_mm;     /* 借用上一个任务的地址空间 */
        if (prev->mm)
            mmgrab(next->active_mm);           /* 从用户任务切来时钉住外壳 */
        else
            prev->active_mm = next->active_mm; /* 内核线程之间转移借用 */
        enter_lazy_tlb(next->active_mm, next);
    } else {
        switch_mm_irqs_off(prev->active_mm, next->mm, next);
    }
    /* ...切换内核栈与寄存器现场... */
}
```

这段代码说明了 `active_mm` 的赋值时机，`next->active_mm` 并不是内核线程自己创建的，而是从 `prev` 那里继承来的，真正决定往 CR3 里写什么的是调度器而不是内核线程本身；当内核线程被换下时，借用关系随之结束，对应的 `mm_count` 引用也会被归还。

除用户进程与内核线程之外，`task_struct.mm` 还可能是 `NULL` 的另一种情况是正在退出的任务，`exit_mm()` 会把 `mm` 置空并释放引用，避免僵尸进程继续占着整个地址空间；僵尸进程留下的只有一个 `task_struct` 与一条内核栈，这一点我们在生命周期部分还会再算一次账。

把视角拉回用户地址空间本身，VMA 是地址空间的基本分段单位，代码段、数据段、堆、栈与每一条 `mmap()` 映射都各自对应一个 `vm_area_struct`，现代服务里几十万条 VMA 并不罕见，`mmap_lock` 负责保护这棵树的读写，`page_table_lock` 保护页表页本身的分配与释放。

VMA 里还带着 `vm_flags`、`vm_file`、`vm_ops` 与 `anon_vma` 这些字段，它们不仅决定这一段地址能不能读、写、执行，也决定了 `fork()` 时这段映射要不要复制、`madvise(MADV_DONTFORK)` 要不要跳过，这些与写时复制的交互留到下一篇讲 `fork` 时再展开。

RSS 统计就是另一条容易读错的账：`/proc/[pid]/status` 里的 `VmRSS` 把父子进程共享的物理页分别计入双方，`fork()` 之后两个进程的 RSS 相加看起来像内存翻倍，真正衡量独占份额要看 `/proc/[pid]/smaps_rollup` 里的 `Pss`。

```bash
$ grep -E '^(VmSize|VmRSS|VmPTE):' /proc/12345/status
VmSize:    4194304 kB
VmRSS:      204800 kB
VmPTE:        1024 kB
$ grep -E '^(Rss|Pss|Shared_Clean):' /proc/12345/smaps_rollup
Rss:  204800 kB
Pss:  102400 kB
Shared_Clean: 102400 kB
```

上面 `VmRSS` 是 200 MB 而 `Pss` 只有 100 MB，说明其中一半物理页正被另一个进程共享、按共享者数量平摊之后只剩一半算在这个进程头上，`VmPTE` 则是页表本身占用的 1 MB；`mm_struct` 里的 `rss_stat` 与 `pgtables_bytes` 就是这些数字在内核里的来源。`smaps_rollup` 里的 `Private_Dirty` 与 `Referenced` 还能进一步区分独占脏页与最近被访问过的页，排查内存持续增长时把 `Rss`、`Pss` 与 `Private_Dirty` 放在一起看，比只盯 `VmRSS` 更容易分清共享、独占与已排队回收的部分。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["dup_mm()：新地址空间"] --> B["mm_users = 1<br/>mm_count = 1"]
    B --> C["clone(CLONE_VM)：mmget()"]
    C --> D["mm_users > 1：多线程共享"]
    D -->|"线程逐个退出 mmput()"| E{"mm_users 归零 ?"}
    B -->|"用户进程退出 mmput()"| E
    E -->|"是"| F["__mmput()：拆 VMA、释放页表与文件映射"]
    F --> G{"mm_count 仍大于 0 ?"}
    G -->|"是：内核线程 active_mm 借用"| H["保留 mm_struct 外壳"]
    H -->|"借用结束 mmdrop()"| I["mm_count 归零，归还 slab"]
    G -->|"否"| I

    classDef live fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef dead fill:#ff79c6,stroke:#ff79c6,color:#282a36
    classDef hold fill:#ffb86c,stroke:#ffb86c,color:#282a36
    class A,B,C,D live
    class E,F,G hold
    class H,I dead
```

图 4 mm_struct 的两级引用计数生命周期。从这里不难看出，`mm_users` 归零并不等于 `mm_struct` 立刻释放，内核线程的 `active_mm` 借用会把外壳的生命周期再往后拖一段，这也是我们在分析内存时不能只看进程 RSS 的原因。

## 文件、信号与家族：共享的边界由指针决定

离开地址空间，我们顺着 `task_struct` 的指针继续往下走，文件表、文件系统上下文、信号结构与家族关系这四组字段，决定了进程之间如何共享资源、如何收发信号、以及谁负责在退出时替它收尸。

文件这一条链是 `task_struct.files` 指向 `files_struct`，`files_struct` 再指向 `fdtable`，`fdtable` 里是一个指向 `struct file` 指针的数组，真正代表打开文件的对象是最后那层 `struct file`。

```c
/* include/linux/fdtable.h 与 fs/file.c，节选简化 */
struct files_struct {
    atomic_t count;                     /* 共享这张表的任务数 */
    bool resize_in_progress;
    struct fdtable __rcu *fdt;          /* 当前生效的 fdtable，可能已扩容 */
    struct fdtable fdtab;               /* 内嵌的小表 */
    spinlock_t file_lock;
    unsigned int next_fd;
    struct file __rcu *fd_array[NR_OPEN_DEFAULT]; /* 初始 64 项 */
};

struct fdtable {
    unsigned int max_fds;               /* 当前数组容量 */
    struct file __rcu **fd;             /* 指向 struct file 的指针数组 */
    unsigned long *close_on_exec;       /* O_CLOEXEC 位图 */
    unsigned long *open_fds;            /* 已打开位图 */
    unsigned long *full_fds_bits;
};
```

`files_struct` 初始只带 64 个槽位，进程打开的文件数超过容量时，内核通过 `expand_files()` 分配更大的 `fdtable` 并把旧表里的指针搬过去，容量按翻倍增长并受 `RLIMIT_NOFILE` 约束；`close_on_exec` 是另一张位图，它标记哪些描述符在 `execve()` 时自动关闭，这张位图在 `fork()` 时会被复制，因此一个 fd 只要在父进程里被标记为 close-on-exec，子进程在 `fork()` 之后到 `execve()` 之前仍然持有它。`RLIMIT_NOFILE` 同时限制 `fdtable` 扩容的数组容量与新 fd 分配，`close_range()` 可以在一次系统调用里把一段 fd 批量关闭，而 `fork()` 时复制 `fdtable` 的开销与当前表大小成正比，所以把 `LimitNOFILE` 调到几十万时，`fork()` 的固定成本也会跟着上升。

`fork()` 复制的是 `fdtable` 里的指针数组，而数组里的每个 `struct file` 对象是共享的，`struct file` 里的 `f_pos` 文件偏移、`f_flags` 状态标志与 `f_cred` 凭证因此对父子进程可见同一份；这就是为什么父进程读走 100 字节之后子进程从第 101 字节继续读，想避免共享就只能用 `open()` 重新打开文件，而不是用 `dup()` 复制描述符。

`close()` 做的事情是清掉 `fdtable` 里的一个表项并递减对应 `struct file` 的引用计数，只有当引用计数归零时文件才真正关闭；如果另一个进程还持有同一个 `struct file`，你在 `/proc` 里会看到它早就不是那个进程的 fd 了，但内核对象并未释放，文件描述符泄漏排查困难的原因就在这里。`struct file` 里有 `f_pos`、`f_flags`、`f_mode`、`f_op`、`f_mapping`、`f_inode` 与 `f_cred` 等字段，其中 `f_count` 是引用计数，`f_cred` 保存打开文件时的凭证引用，`close()` 只是把 `f_count` 减一，真正释放要等最后一个引用消失。

`CLONE_FILES` 让父子任务共享同一个 `files_struct` 而不是复制一份，一方 `close()` 的 fd 另一方立刻看不到，线程正是靠这个标志共享文件表；`files_struct` 里的 `count` 与 `file_lock` 就是为这种并发访问准备的，多个线程同时 `open()` 或 `close()` 必须在锁内完成位图查找与扩容。

与文件表并列的是 `fs_struct`，它保存进程的根目录 `root`、当前工作目录 `pwd`、权限掩码 `umask` 与 `in_exec` 标记，`chdir()` 与 `chroot()` 修改的正是这个对象。

把 `fs_struct` 从 `files_struct` 里独立出来，是因为「进程站在哪个目录下」与「进程打开了哪些文件」是两件正交的事；`clone(CLONE_FS)` 共享 `fs_struct` 之后，一个线程调用 `chdir()` 会同时改变所有共享者的当前目录，多线程程序里如果用相对路径做文件操作，这种共享就可能制造竞态。

`chroot()` 修改 `root` 需要 `CAP_SYS_CHROOT`，它只改变路径解析的起点而不改变挂载视图，安全性依赖调用者对目录树的控制；容器里更多依赖挂载命名空间来构造根文件系统，但 `fs_struct.root` 依然是进程路径解析的起点，`fs->root` 里保存的是一个 `path`，包含 `vfsmount` 与 `dentry` 两个引用。

信号这一侧的核心是 `signal_struct` 与 `sighand_struct`，前者是线程组共享的信号账本，后者是线程组共享的信号处置函数表，`task_struct` 里的 `signal` 与 `sighand` 两个指针就是它们之间的连接。

```c
/* include/linux/sched/signal.h，节选简化 */
struct signal_struct {
    refcount_t sigcnt;
    int nr_threads;                 /* 线程组内的执行流数量 */
    struct list_head thread_head;
    wait_queue_head_t wait_chldexit;/* 等待子进程退出的队列 */
    struct sigpending shared_pending;/* 进程级待处理信号 */
    struct rlimit rlim[RLIM_NLIMITS];/* 进程级资源限制 */
    unsigned long maxrss, cmaxrss;
    struct task_struct *leader;
    struct pid *pgrp, *session;
    struct tty_struct *tty;
    u64 utime, stime, cutime, cstime;
    short oom_score_adj, oom_score_adj_min;
};

struct sighand_struct {
    refcount_t count;
    struct k_sigaction action[_NSIG]; /* 信号处置函数表 */
    spinlock_t siglock;               /* 保护处置表与待处理队列 */
};
```

`signal_struct` 承载的是进程级属性：信号处置、进程级待处理信号、线程组统计、`RLIMIT_*` 资源限制与 OOM 评分都在这里；`sighand_struct` 保存 `action[_NSIG]` 表，解释了一个常见的困惑——在一个线程里调用 `sigaction()` 为什么整个进程的处置行为都会改变，因为这张表本来就是线程组共享的。`CLONE_SIGHAND` 必须与 `CLONE_VM` 一起使用，`CLONE_THREAD` 又必须与 `CLONE_SIGHAND` 一起使用，这三条约束保证了线程组内的信号处置表、地址空间与线程组归属不会出现半共享状态。

**一个进程的所有线程共享同一张资源限制表，`RLIMIT_*` 从来不是线程级属性。** 在 `signal_struct` 的 `rlim` 数组里，每一项都有软限制 `rlim_cur` 与硬限制 `rlim_max` 两个值，软限制是实际生效的门槛，硬限制是软限制能调到的上限，只有持有 `CAP_SYS_RESOURCE` 的进程才能把硬限制往上调，`prlimit()` 从 2.6.36 开始允许读取或修改另一个进程的限制，`/proc/[pid]/limits` 则是排障时最先该看的文件。

待处理信号则分成两份队列：`task_struct.pending` 是线程私有的，只有定向发给某个线程的信号才进这里；`signal_struct.shared_pending` 是进程共享的，`kill(pid, sig)` 这类投递给进程的信号先进共享队列，再由内核在唤醒时挑一个没有阻塞该信号的线程去处理。

**信号是发给进程还是发给线程，取决于投递入口与待处理队列，而不是取决于接收者是否愿意。** 这也解释了为什么多线程程序里某些信号处理函数只在特定线程上执行，排查这类问题时不能用 `ps` 的进程号去猜，而要结合 `tgkill()`、线程的信号屏蔽字与 `shared_pending` 的投递规则一起看。

家族关系由 `real_parent`、`parent`、`children`、`sibling` 与 `group_leader` 几个字段构成，`real_parent` 指向生物学意义上的父进程，也就是调用 `fork()` 的那个，`parent` 指向负责在它退出时收到通知并回收它的那个。

对绝大多数进程两者指向同一个对象，但当进程被 `ptrace` 跟踪时 `parent` 会被临时改成调试器，当祖先设置了 subreaper 时 `parent` 也可能指向一个更近的接管者；**`real_parent` 回答的是谁生了我，`parent` 回答的是谁给我收尸**，`getppid()` 读的是 `real_parent` 的 `tgid`，而真正决定 `SIGCHLD` 发给谁与退出状态被谁回收的是 `parent`。`ptrace` 字段记录调试关系，`ptraced` 链表串起被跟踪的子进程，调试器退出时内核会把 `parent` 恢复回去，所以 `real_parent` 与 `parent` 的分叉是临时的而不是永久的。

`children` 与 `sibling` 构成一棵双向循环链表树，`children` 挂在父进程的 `task_struct` 上，`sibling` 挂在本进程身上；修改这棵树需要 `tasklist_lock` 或者 `sighand->siglock` 保护，遍历时则要配合 RCU，否则另一个 CPU 上的 `fork()` 或退出路径会把链表指针改到一半。

父进程先退出时，内核在 `exit_notify()` 里调用 `find_new_reaper()` 为孤儿子进程寻找新的父进程，优先选择设置了 `PR_SET_CHILD_SUBREAPER` 的最近祖先，找不到才交给 PID 1；3.4 引入的 `PR_SET_CHILD_SUBREAPER` 让容器运行时与 `systemd` 这类进程可以把自己声明为收养人，避免孤儿进程被宿主机上的 `init` 收养之后跑出容器进程树。父进程退出时子进程还会收到 `pdeath_signal` 指定的信号，`prctl(PR_SET_PDEATHSIG)` 就是它的设置入口；`signal_struct` 里的 `oom_score_adj` 则是进程级 OOM 评分，线程组内所有线程共享同一个值。

线程组、系统调用与信号投递的关系可以再收成一张图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    subgraph TG["线程组（tgid = 12345）"]
        T1["task_struct tid=12345<br/>pending 私有队列"]
        T2["task_struct tid=12346<br/>pending 私有队列"]
        T3["task_struct tid=12347<br/>pending 私有队列"]
    end
    SG["signal_struct（共享）<br/>shared_pending / rlim / 统计"]
    SH["sighand_struct（共享）<br/>action 表 / siglock"]
    MM["mm_struct（共享）"]
    FL["files_struct（共享）"]
    FS["fs_struct（共享）"]
    T1 --> SG
    T2 --> SG
    T3 --> SG
    T1 --> SH
    T2 --> SH
    T3 --> SH
    T1 --> MM
    T2 --> MM
    T3 --> MM
    T1 --> FL
    T2 --> FL
    T3 --> FL
    T1 --> FS
    T2 --> FS
    T3 --> FS
    KILL["kill(12345, sig)"] -->|"进程级投递"| SG
    TGKILL["tgkill(12345, 12346, sig)"] -->|"线程级投递"| T2

    classDef task fill:#ff79c6,stroke:#ff79c6,color:#282a36
    classDef shared fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef send fill:#ffb86c,stroke:#ffb86c,color:#282a36
    class T1,T2,T3 task
    class SG,SH,MM,FL,FS shared
    class KILL,TGKILL send
```

图 5 线程组内的共享边界与两条信号投递路径。从这张图不难看出，线程组内的每个 `task_struct` 都有独立的 `pending` 队列，却共享同一份 `signal_struct`、`sighand_struct`、`mm_struct`、`files_struct` 与 `fs_struct`，`kill` 投到共享队列再由内核选线程，`tgkill` 直接投到指定线程的私有队列。

线程组并不要求所有执行流共享全部资源，`CLONE_THREAD` 只要求共享信号与地址空间，文件表与文件系统上下文可以独立复制；这也意味着同一个线程组里完全可能出现某个线程 `unshare(CLONE_FS)` 之后拥有独立工作目录的情况，排查时不能假设线程组等于共享一切。线程模型的历史与 `clone()` 标志的完整组合，我在 [[Linux/进程与调度/07 线程的真相——Linux 为什么没有真正的线程|线程的真相]] 那一篇里会继续展开。

沿着共享边界继续往下，最后剩下的就是每个执行流最私有的部分：内核栈、寄存器现场，以及 `task_struct` 本身的创建与回收。

## 内核栈、创建与回收：task_struct 的生命周期

每个执行流都有一条独享的内核栈，用来在内核态执行时存放函数调用链与局部变量，x86-64 上这条栈的大小由 `THREAD_SIZE` 定义，默认是 16 KB，而记录「当前是哪个任务」的 `thread_info` 与 `current` 宏的取法，在 4.9 前后发生过一次重要变化。

```c
/* 4.9 之前：thread_info 位于内核栈底部，current 靠栈指针对齐算出 */
static inline struct thread_info *current_thread_info(void)
{
    return (struct thread_info *)(current_stack_pointer & ~(THREAD_SIZE - 1));
}

/* 4.9 之后：thread_info 内嵌进 task_struct，current 读每 CPU 变量 */
DECLARE_PER_CPU(struct task_struct *, current_task);

static __always_inline struct task_struct *get_current(void)
{
    return this_cpu_read_stable(current_task);
}
```

旧布局的优点是快，栈指针对齐到 16 KB 边界之后减一次掩码就能拿到 `thread_info`，再通过里面的 `task` 指针找到 `task_struct`；缺点是内核栈没有硬件保护，一旦某个递归函数或者超大局部数组越界，最先被覆盖的恰恰是栈底那几十字节的 `thread_info`，攻击者若能控制栈溢出内容，就可能把 `task` 指针指向伪造的内存，再借 `current` 的使用点完成提权。

`THREAD_INFO_IN_TASK` 把 `thread_info` 挪进 `task_struct` 内部，x86-64 从 4.9 开始默认启用，arm64 也在相近版本完成迁移，`current` 改为读取每 CPU 区的 `current_task` 变量，代价是多一次访存，收益是栈溢出不再直接摧毁进程身份。

**`THREAD_INFO_IN_TASK` 的真正动机不是省内存，而是不让栈溢出直接改写进程身份。** 与之配套的还有 `CONFIG_VMAP_STACK` 把内核栈分配到 vmalloc 区域、在两端各留一个未映射的守护页，以及 `CONFIG_STACKPROTECTOR_STRONG` 在栈帧里插入金丝雀值，这些机制组合起来才把内核栈从「谁溢出谁遭殃」变成「溢出立刻触发异常」。`thread_info.flags` 里放的是 `TIF_NEED_RESCHED`、`TIF_SIGPENDING`、`TIF_NOTIFY_RESUME` 这类按执行流挂载的标志位，调度与信号投递在返回用户态之前会检查这些位，避免每一次轮询都去读一个全局状态。

内核栈的地址保存在 `task_struct.stack` 里，切换出去的内核栈指针与寄存器现场保存在 `thread_struct` 中，x86-64 的 `thread_struct` 还包含 `fsbase`、`gsbase`、浮点与 SIMD 现场 `fpu`、I/O 位图与硬件断点等字段。

**内核栈的 16 KB 是每个执行流都要预付的固定成本。** 加上一个约 7 KB 的 `task_struct`，创建一个执行流光这两块不可换出的内存就超过 20 KB，一万个线程就是 200 MB 常驻内存，其中大部分线程的内核栈处于完全空闲状态，这也是高并发服务倾向于用事件驱动模型把连接数与线程数解耦的原因之一。

`copy_thread()` 负责把新任务的初始栈帧布置成「刚从一次调度中恢复」的样子，对用户态 `fork()` 而言，它把父进程此刻的 `pt_regs` 复制到子进程内核栈上，然后把返回寄存器 `ax` 置为 0；对内核线程而言，它布置的初始帧让 `ret_from_fork` 直接跳进 `kthread()` 入口；对带新栈的 `clone()` 而言，它把 `sp` 改成参数指定的用户栈并让新线程从指定函数开始执行。

```c
/* arch/x86/kernel/process.c，大幅简化 */
int copy_thread(struct task_struct *p, const struct kernel_clone_args *args)
{
    struct pt_regs *childregs = task_pt_regs(p);

    if (args->fn) {                        /* 内核线程或 clone 的入口函数 */
        memset(childregs, 0, sizeof(struct pt_regs));
        childregs->ret_addr = (unsigned long)ret_from_fork;
        childregs->bx = (unsigned long)args->fn;
        return 0;
    }

    *childregs = *current_pt_regs();       /* 复制父进程用户态寄存器现场 */
    childregs->ax = 0;                     /* 子进程看到 fork() 返回 0 */
    if (args->stack)
        childregs->sp = args->stack;       /* 新线程使用自己的用户栈 */
    return 0;
}
```

**`fork()` 子进程返回 0，不是一次特殊分支，而是初始栈帧里 `rax` 被预先布置好的结果。** 父进程与子进程共用同一条从 `ret_from_fork` 返回用户态的路径，差异只在 `task_struct` 的创建阶段被写进了寄存器初值，这种把差异压缩到初始化阶段、让稳态路径保持单一的做法，在内核里非常典型。

`task_struct` 自身的创建从 `dup_task_struct()` 开始，它先调用 `alloc_task_struct_node()` 从 `task_struct` 的 slab 缓存里取一个对象，再调用 `alloc_thread_stack_node()` 分配内核栈，最后用 `arch_dup_task_struct()` 把父进程的结构体整块复制过来。

```c
/* kernel/fork.c，大幅简化 */
static struct task_struct *dup_task_struct(struct task_struct *orig, int node)
{
    struct task_struct *tsk;
    unsigned long *stack;

    tsk = alloc_task_struct_node(node);
    if (!tsk)
        return NULL;
    stack = alloc_thread_stack_node(tsk, node);
    if (!stack)
        goto free_tsk;

    tsk->stack = stack;
    arch_dup_task_struct(tsk, orig);   /* 先整块复制，再定点修正 */
    /* copy_process() 后续会重置 thread、统计计数与部分 flags */
    return tsk;
free_tsk:
    free_task_struct(tsk);
    return NULL;
}
```

**`task_struct` 的逐字节复制加定点修正，把继承语义变成了默认行为。** 复制完之后，`prio`、`policy`、`cpus_mask`、`cred`、`nsproxy`、cgroup 归属这些策略与归属字段原样保留，因为子进程默认继承父进程的调度属性、权限与视图；被清空的是 `stack`、`thread`、上下文切换计数、CPU 时间统计与锁状态这些与「执行流物理现场」相关的字段，清空与保留的分界线正好定义了 `fork()` 的继承语义。

新任务创建完成后，`sched_fork()` 把它标记成 `TASK_NEW` 并初始化调度实体，CFS 会把新任务的 `vruntime` 放在当前运行队列最小虚拟时间附近而不是直接继承父进程的旧值，避免新任务一上来就抢占一切或者被长期饿死；随后 `wake_up_new_task()` 把状态改成 `TASK_RUNNING` 并入队，从这一刻起它才真正参与调度竞争。`dup_task_struct()` 失败时要把刚分配的内核栈还掉，`copy_process()` 后续任何一个 `copy_*()` 失败都会沿 `bad_fork_*` 标签逆序回滚，`task_struct` 与内核栈属于最早分配的资源，所以它们也最后被释放。

一个 `task_struct` 走到生命终点时，`do_exit()` 会释放它名下的地址空间、文件表、文件系统上下文、信号结构与命名空间，但不会释放 `task_struct` 本身与内核栈，因为父进程还要通过它们拿到退出状态。

**僵尸进程占用的不是数据页，而是一个 `task_struct` 加一条内核栈。** 父进程调用 `wait4()` 之后，`release_task()` 才会把子进程从进程树与哈希表里摘掉，调用 `put_task_struct()` 递减引用计数，等 RCU 宽限期结束再通过 `free_task()` 把结构体与内核栈还给 slab，所以僵尸进程既占着约 20 KB 内存，又占着一个 PID，数量多了之后会先撞上 `RLIMIT_NPROC` 或 `pid_max`。`task_struct` 的释放还受 RCU 保护，`put_task_struct_rcu_user()` 把回收推迟到一个宽限期之后，避免另一个 CPU 正在 `rcu_read_lock()` 里遍历 `children` 时对象被立刻还给 slab；`get_task_struct()` 与 `put_task_struct()` 则是外部读者维持引用的标准配对。

```bash
$ ps -eo pid,ppid,stat,comm | awk '$3 ~ /^Z/ {print}'
 4211  4200 Z    defunct-app
$ grep -E '^task_struct ' /proc/slabinfo
task_struct 1127 1344 7040
```

上面 `ps` 输出里状态为 `Z` 的进程已经不再占用用户页表，但它的 `task_struct` 仍在 `task_struct` 的 slab 缓存里占着一个对象，父进程只要不调用 `wait`，这个对象就不会回到空闲列表；退出路径的完整细节与 `wait` 的回收规则，我在 [[Linux/进程与调度/05 进程的终结与善后——exit、wait 与僵尸进程|进程的终结与善后]] 那一篇里会继续展开。

最后必须划清一条边界：`task_struct` 是内核内部数据结构，不是稳定 ABI，字段的增删、改名与重排在内核版本之间随时发生，5.14 把 `state` 改成 `__state`、6.1 把 VMA 组织从红黑树换成 maple tree、6.12 为 `sched_ext` 增加 `scx` 字段，都是近在眼前的例子。`/proc/[pid]/stat` 的第二个字段是包在圆括号里的 `comm`，它可以包含空格与括号，解析时必须先找最后一个右括号再切分字段，依靠空白分列的写法会在进程名带空格时整体错位；`/proc/[pid]/status` 的字段虽然更规整，多个文件之间仍然没有一致性快照，跨文件拼接时要接受两次读取之间状态已经变化。

**`task_struct` 的字段布局不是稳定 ABI，跨版本读取只能走 BTF、`/proc` 或 BPF 这类稳定接口。** 自己编译的内核模块只能与同一棵源码树匹配，跨版本分析工具应该通过 `CONFIG_DEBUG_INFO_BTF` 在运行时查询偏移，或者用 `drgn` 这类基于 BTF 的调试器读取 vmcore，而不是把某个版本的字段偏移硬编码进程序。

即使能读到字段，也不代表能安全地读：`children` 与 `sibling` 受 `tasklist_lock` 或 RCU 保护，信号队列与处置表受 `sighand->siglock` 保护，`task_struct` 自身生命周期靠 `usage` 引用计数维持，遍历进程列表要先 `get_task_struct()` 拿一个引用，脱离这些保护直接访问会读到撕裂的值或已经释放的对象。`task_lock()` 经由 `task_struct.alloc_lock` 保护 `fs`、`files`、`nsproxy` 等指针的替换，`pi_lock` 保护优先级与等待链，`sighand->siglock` 保护信号，`tasklist_lock` 保护家族链表，读单个字段前先问它归哪把锁管，比背字段名重要得多。

`/proc/[pid]` 下的文件也只是瞬间快照，多个文件之间没有一致性保证，跨文件拼出来的信息可能与真实状态矛盾；`current` 宏在中断上下文里返回的是被中断的那个进程而不是某个专门处理中断的线程，这些细节在写内核模块或者做在线追踪时都要心里有数。

把前面这些线索收拢一下，读 `task_struct` 的正确方式不是记住两百多个字段名，而是带着问题沿指针链走：想知道一个进程占了多少内存，就沿 `mm`、`mm_mt` 与 `rss_stat` 走；想知道它为什么没被调度，就沿 `__state`、`prio` 与 `se.vruntime` 走；想知道它的权限从哪里来，就沿 `cred` 与五个能力集合走。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 进程描述符 `task_struct` 的字段分组、共享边界与生命周期。

回顾整条主线，我们先从 Unix 的静态进程表出发，理解了动态分配与字段外移为什么能让 `task_struct` 用一个指针撬动整个子系统的状态，也看到了热字段聚簇、内嵌调度实体与配置项如何决定这个结构体的大小与缓存行为；接着沿着身份字段拆开了 `pid` 与 `tgid`、`comm`、`cred` 的不可变替换与 `nsproxy` 的原子切换；然后进入调度部分，看清了 `__state` 位掩码、三套优先级、三套调度实体与 `on_rq`、`on_cpu` 之间的分工；随后走过地址空间、文件表、信号结构与家族关系，理解了 `mm_users` 与 `mm_count` 两级引用计数如何支撑内核线程的懒 TLB 借用，也理解了线程组内哪些资源共享、哪些资源私有；最后落到内核栈布局、`copy_thread()` 的初始栈帧、`dup_task_struct()` 的继承语义与僵尸进程的回收成本上。

**`task_struct` 的本质，是内核为每条执行流维护的一份资源归属与状态账本。** 它用指针共享换取复制成本的下降，又用引用计数与锁把共享带来的生命周期问题重新收拢，理解了这本账，你就能明白为什么线程在 Linux 里只是共享更多资源的进程，为什么内核线程没有 `mm` 却仍要参与调度，以及为什么这个结构体的字段布局永远不能当作稳定接口来依赖。

在下一篇文章中，我们会沿着这本账的创建路径继续往下走，进入 [[Linux/进程与调度/03 进程的诞生——fork 的内核之旅|fork 的内核之旅]]，看看内核究竟是如何把父进程的这本账复制出一份新的来，以及写时复制、`vfork` 与 `clone3` 在这个过程里各自扮演什么角色。

## 参考资料

1. Linux 内核源码，`include/linux/sched.h`、`include/linux/sched/signal.h`、`include/linux/cred.h`、`include/linux/mm_types.h`、`kernel/fork.c`、`kernel/cred.c`、`fs/proc/array.c`: https://github.com/torvalds/linux
2. Linux Kernel Documentation, *The Linux Kernel API: Task Structs* 与 *Credentials*: https://docs.kernel.org/kernel-hacking/index.html
3. Linux man-pages, *clone(2)*、*fork(2)*、*prctl(2)*、*setuid(2)*、*capabilities(7)*、*proc(5)*: https://www.kernel.org/doc/man-pages/
4. Robert Love, *Linux Kernel Development*, 3rd Edition, Addison-Wesley, 2010.
5. Daniel P. Bovet & Marco Cesati, *Understanding the Linux Kernel*, 3rd Edition, O'Reilly, 2005.
6. Mel Gorman, *Understanding the Linux Virtual Memory Manager*, Prentice Hall, 2004.
7. Linux Kernel Documentation, *User Namespaces* 与 *Namespaces*: https://docs.kernel.org/administration/namespaces/index.html
8. Jonathan Corbet, *The XArray data structure* 与 *Maple tree* 相关 LWN 报道: https://lwn.net/Kernel/Index/
