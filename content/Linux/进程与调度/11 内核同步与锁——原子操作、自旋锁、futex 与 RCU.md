---
title: "11 内核同步与锁——原子操作、自旋锁、futex 与 RCU"
date: 2026-12-21
tags: [Linux, 内核, 并发编程, 性能优化]
keywords: [SMP, memory barrier, READ_ONCE, atomic_t, spinlock, qspinlock, raw_spinlock, mutex, rwsem, rt_mutex, priority inheritance, seqlock, per-CPU, RCU, grace period, futex, lockdep, perf lock, bpftrace]
aliases: [内核同步与锁, Linux 锁机制, Linux 内核同步原语]
---

# 11 内核同步与锁——原子操作、自旋锁、futex 与 RCU

**摘要：**

在上一篇文章里，我们沿着管道、共享内存与 Socket 走完了进程间通信的路径，最后停在共享内存的那条边界上：内核只负责让双方看到同一块内存，至于谁先写谁后读、写到一半会不会被读到，全部要由应用自己解决。其实不止跨进程，同一进程里的多个线程、进程上下文与中断处理程序、多个 CPU 核之间，只要共享一份内存，就都要面对同一组问题：编译器和 CPU 会重排访问顺序，并发执行的临界区会交错，读多写少的场景又经不起一把锁的开销。本文沿着这条线索讲清 Linux 内核同步原语的完整谱系：从 SMP 下的内存屏障、`READ_ONCE` 与原子操作讲起，说明自旋锁为什么不能睡眠、ticket 锁如何演化成 queued spinlock，再进入可以睡眠的 mutex、rwsem 与优先级继承，以及 seqlock、per-CPU 变量和 RCU 这三种少写多读的取巧办法；最后下沉到用户态 futex 的等待队列与 `FUTEX_WAIT` 的原子性，并给出 lockdep、perf lock、bpftrace 与 watchdog 的排查路径。读完之后，你应当能够判断一个共享变量该用哪一层原语，也能看懂一次锁竞争从现场到源码的完整链路。

## 从两个 CPU 同时加一说起：同步问题的起点

在上一篇文章 [[Linux/进程与调度/10 进程间通信全景——管道、信号、共享内存与 Socket 的内核实现|进程间通信]] 中，我们沿着管道、共享内存与 Socket 走完了进程之间传递数据的路径，也看到共享内存是唯一真正零拷贝、却完全不提供同步的原语。

今天这篇文章，我们就把那句「同步要由应用自己解决」拆开来看：Linux 内核到底提供了哪些同步原语，它们各自依赖什么硬件与内存序假设，又在什么场景下会失效；我们既会看它们在源码里的数据结构与快速路径，也会看锁竞争真正发生时该怎么把现场捞出来。

同样的共享内存问题不只发生在两个进程之间，同一进程的多个线程、进程上下文与中断处理程序、多个 CPU 核之间，只要同时访问一份数据，都会撞上同一组麻烦。

我们先从最小的一段代码看起：两个 CPU 同时执行 `counter++`，你觉得最后 `counter` 的值应该是多少？

```c
/* 看起来只有一行，机器层面却至少拆成三步 */
counter++;   /* load counter -> add 1 -> store counter */
```

如果你把这段代码交给两个核并发执行，最后的结果很可能不是 2 而是 1，因为在机器指令层面，`counter++` 至少被拆成了读、加一、写回三步；更麻烦的是，开启优化后的编译器完全可以把循环里的读取提到循环外缓存进寄存器，让缺了 `READ_ONCE()` 的等待循环永远转下去。

设想 CPU0 和 CPU1 同时读到 0，各自加一后都往同一地址写回 1，后一次写入覆盖了前一次，丢失更新就这样发生了；在 C 语言语义里，这还是未定义行为，编译器同样有权把一次读改写成多次。

内核里共享的对象比一个整数复杂得多，链表节点、引用计数、页表项与路由缓存的变化往往跨越多个字段，只用一条原子加指令根本不够；两个核同时往同一张链表插入节点、同时给同一个页加引用，任何一个字段单独原子都不能保证整体不变式成立。

就算只有一个整数，编译器与 CPU 也可能让程序看起来没有按你写的顺序执行，我们来看一个经典的消息发布例子。

```c
/* CPU0：先写数据，再置标志 */
data = 42;
ready = 1;

/* CPU1：等到标志后读取数据 */
while (!ready)
    ;
if (data != 42)
    pr_err("data = %d\n", data);   /* 可能打印 0 */
```

这段代码有两处会出问题：其一，编译器可以把 `ready` 的读取提到循环外缓存进寄存器，让循环永远等不到变化，也可以重排两条写指令；其二，即便指令顺序没动，CPU 的存储缓冲也可能让 `ready = 1` 先被另一个核看见。

在 x86 上，TSO（Total Store Order）允许 store 与后续 load 重排，store buffer 里的写还没落到缓存，另一个核就可能先读到标志；ARM64 的内存模型更宽松，没有数据依赖的访问也允许被观察到不同的顺序。同一段 C 代码在 x86 上偶尔正确、换到 ARM64 服务器上就暴露问题，原因往往就在这里，靠试运行碰运气是靠不住的。

这里要区分两个概念：缓存一致性保证的是同一个地址的写最终按一致顺序被看见，它并不保证两个不同地址之间的先后顺序；跨变量的顺序，要靠内存屏障或者具备获取释放语义的原子操作来建立。内存屏障的意义就是在编译器与 CPU 之间画出一条线，告诉编译器不要把访问越过这个点，也告诉 CPU 越过这个点之后的访问才能被观察到。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["CPU0 源码：data = 42 之后 ready = 1"] --> B["编译器：可能重排写、缓存读进寄存器"]
    B --> C["CPU0 存储缓冲：写操作暂未落缓存"]
    C --> D["互连与缓存一致性：只保证单地址一致"]
    D --> E["CPU1 先观察到 ready == 1"]
    E --> F["CPU1 读到 data 仍可能是旧值 0"]
    G["smp_wmb 或 smp_store_release：约束写侧顺序"] -.-> C
    H["smp_rmb 或 smp_load_acquire：约束读侧顺序"] -.-> E
```

图 1 展示了同一条写指令在编译器、存储缓冲与互连三个层次上被推迟或重排的可能，也标出了写屏障与读屏障各自约束的位置。

如上图所示，要让 `data` 先于 `ready` 对另一个核可见，写侧必须在两次写之间放一个 `smp_wmb()` 或者用 `smp_store_release()` 发布 `ready`，读侧则要在读到标志后用 `smp_rmb()` 或 `smp_load_acquire()` 再读数据。

```c
/* 只约束编译器，不生成任何 CPU 指令 */
barrier();

/* 约束编译器与 CPU 的单向顺序 */
smp_wmb();                  /* 之前的写先于之后的写可见 */
smp_rmb();                  /* 之前的读先于之后的读完成 */
smp_store_release(&ready, 1);
if (smp_load_acquire(&ready))
    use(READ_ONCE(data));

/* 完整屏障：两侧的读写都不能越过它 */
smp_mb();
```

上面这段代码把内核里最常用的几种屏障摆在一起：`barrier()` 是纯编译器屏障，`smp_rmb()` 与 `smp_wmb()` 约束单向顺序，`smp_mb()` 是双向完整屏障，而 `smp_load_acquire()` 与 `smp_store_release()` 把顺序语义直接绑定在一次内存访问上。

`READ_ONCE()` 与 `WRITE_ONCE()` 解决的是编译器和访问粒度问题：它们保证一个对齐的标量只被读写一次，不会被拆成多次窄访问、合并或者缓存进寄存器，但它们本身不提供跨变量的硬件顺序保证。

还有一个常见误解是把 `volatile` 当成同步原语：`volatile` 只阻止编译器优化掉访问，既不保证原子性，也不提供任何内存序，更不能约束两个变量之间的先后关系，内核里的 `READ_ONCE()` 在实现上虽然借用了 volatile，但它被设计成比 volatile 更精确的单次访问约定。

在具体实现上，x86 的 `smp_load_acquire()` 与 `smp_store_release()` 就是普通 load 与 store，因为 TSO 本身已经保证了这类单向顺序，只有完整屏障才需要 `mfence` 或者带 `lock` 前缀的指令；ARM64 则要生成 `ldar`、`stlr` 与 `dmb ish` 这样的指令。

内核把这些规则整理在 `Documentation/memory-barriers.txt` 与 `tools/memory-model/` 下，后者用 litmus 测试描述 LKMM（Linux-Kernel Memory Model），让你可以验证一段无锁代码在所有允许的重排下是否都成立；常见的 litmus 用例正是上面那种消息发布模式，herd7 会在模型允许的重排下枚举结果，如果某个用例出现了 `data = 0`，就说明代码缺了一道该有的屏障。

对内核对共享整数做读改写，要使用 `atomic_t` 或 `atomic64_t` 提供的接口，它们把一个读、一个算术运算和一次写打包成不可分割的一条或者一段原子操作。

```c
static atomic_t in_flight = ATOMIC_INIT(0);

atomic_inc(&in_flight);                      /* 计数加一 */
bool idle = atomic_dec_and_test(&in_flight); /* 减到 0 时才返回 true */

/* 只有当前值是 0 时才把它改成 1，返回值是旧值 */
int old = atomic_cmpxchg(&state, 0, 1);
```

上面这几行覆盖了内核里最常用的原子接口：`atomic_inc()` 与 `atomic_dec_and_test()` 管计数，`atomic_cmpxchg()` 用比较并交换实现条件更新，返回值是旧值，只有返回 0 时才说明这次抢占成功。

这里还可以再细分一层：`atomic_t` 是 32 位整数的原子操作，`atomic64_t` 是 64 位整数的原子操作，前缀 `atomic_fetch_` 的接口返回旧值，带 `_acquire`、`_release`、`_relaxed` 后缀的变体允许你精确指定内存序；而 `refcount_t` 专门管理对象生命周期，会在计数从 0 自增、溢出或者归零后继续减少时发出告警，避免把普通原子计数器误用成引用计数。需要记住的是，`atomic_read()` 只是一次普通读，它取到的值在下一条指令执行时可能已经过时，只有把读、判断和写放进同一组原子操作里，条件更新才不会被另一个核插队。

在硬件层面，x86 的原子读改写靠 `lock` 前缀实现，它会把目标 cacheline 锁住，并借助 MESI 协议让其他核的副本失效；ARM64 早期用 `ldxr`、`stxr` 这对独占读写指令在循环里重试，ARMv8.1 之后则可以用 `ldaddal`、`casal` 这样的 LSE 原子指令一次完成。

这条开销曲线很容易被忽略：没有竞争时，一次原子加不过是几十个周期的事，一旦很多核同时改同一个 cacheline，缓存行在核间来回迁移，延迟和吞吐都会迅速恶化，所以内核里大量统计计数器宁愿用 per-CPU 变量而不是全局原子 64 位整数。

**原子操作保证的是单次读改写的不可分割，内存屏障保证的是多次访问之间的先后顺序。**

但原子操作只能保护单个字，不能把多个字段的变化合成一个整体，也解决不了「读到一致的多字段快照」这类需求，这就是自旋锁、睡眠锁与读多写少原语登场的理由。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    S["共享数据访问"] --> Q1{"临界区能否睡眠？"}
    Q1 -->|"不能，硬中断或极短临界区"| SP["自旋锁：raw_spinlock 与 spinlock"]
    Q1 -->|"能，可能等待 IO 或内存分配"| MT["睡眠锁：mutex 与 rwsem"]
    S --> Q2{"读写比例与数据形态？"}
    Q2 -->|"单字、指针、计数"| AT["原子操作与内存屏障"]
    Q2 -->|"读多写少、单写者短更新"| SL["seqlock"]
    Q2 -->|"读多写少、可延迟回收"| RC["RCU"]
    Q2 -->|"每 CPU 独立累加"| PC["per-CPU 变量"]
    S --> Q3{"跨进程共享同一把锁？"}
    Q3 -->|"是"| FT["futex：用户态快速路径加内核等待队列"]
    classDef core fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef choice fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class S,SP,MT,AT,SL,RC,PC,FT core
    class Q1,Q2,Q3 choice
```

图 2 把本篇要讲的同步原语按「能否睡眠、读写比例、是否跨进程」三个问题放在一张图上，后面几节会沿着这张图逐项展开。

从上图不难看出，选择同步原语的第一步不是问哪个最快，而是先确定等待者能不能睡眠、写者出现的频率有多高，以及这份数据最终要被谁看到。

**内核同步的第一原则，是先让数据访问在正确的顺序上发生，再谈用什么锁去收窄临界区。**

## 自旋锁：不能睡眠的临界区守卫

原子操作只能保护单个字或单个指针，一旦要同时维护「链表节点已经插好」与「队列长度加一」这两个不变式，就必须把多步操作圈进一个临界区，这就是锁的起点。

```c
static DEFINE_SPINLOCK(queue_lock);
static LIST_HEAD(job_list);
static unsigned int queue_len;

void enqueue_job(struct job *job)
{
    unsigned long flags;

    spin_lock_irqsave(&queue_lock, flags);
    list_add_tail(&job->node, &job_list);
    queue_len++;
    spin_unlock_irqrestore(&queue_lock, flags);
}
```

上面这个入队函数把「挂链表」和「计数加一」放进了同一个临界区，`spin_lock_irqsave()` 在加锁的同时关掉本地中断并把原来的中断状态存进 `flags`，解锁时再原样恢复。

你可能会问，为什么这里不直接用 mutex 呢？答案取决于临界区长度与上下文：临界区只有几条指令时，睡眠再唤醒的代价远高于自旋等待，而且中断处理程序根本不能睡眠，只有自旋锁能在那种上下文里使用。

在理解 spinlock 之前，先把 `spinlock_t` 与 `raw_spinlock_t` 的关系拆开看，二者在普通内核里几乎是同一层包装，但在实时内核里会走向不同的实现。

```c
/* include/linux/spinlock_types.h，简化 */
typedef struct spinlock {
    union {
        struct raw_spinlock rlock;
        /* ... */
    };
} spinlock_t;

typedef struct raw_spinlock {
    arch_spinlock_t raw_lock;   /* x86 上是 qspinlock */
} raw_spinlock_t;
```

上面这段结构里最关键的是 `arch_spinlock_t raw_lock`，它是真正落在内存里的锁字；`spinlock_t` 在 `PREEMPT_RT` 配置下会被替换成基于 `rt_mutex` 的可睡眠锁，而 `raw_spinlock_t` 在任何配置下都保持自旋，因此内核里那些依赖「关抢占、不能睡眠」的底层代码必须使用 `raw_spinlock_t`。调试配置下还会额外记录 magic 与 owner CPU，一旦出现自锁死局，告警里就能直接看到是谁在哪个 CPU 上拿着这把锁。

在 x86 与 ARM64 这类架构上，`arch_spinlock_t` 如今就是 qspinlock，一个 32 位的联合体，把锁状态、等待标记和队尾信息压在同一个字里。

```c
/* include/asm-generic/qspinlock_types.h */
typedef struct qspinlock {
    union {
        atomic_t val;
        struct { u8 locked; u8 pending; };       /* 低字节已持有，次字节有等待者 */
        struct { u16 locked_pending; u16 tail; };/* tail 编码 CPU 号与节点下标 */
    };
} arch_spinlock_t;
```

这个结构把一次锁竞争拆成了两条路径：快路径里 `queued_spin_lock()` 只用一次 `cmpxchg` 把 `locked` 从 0 改成 1，慢路径进入 `kernel/locking/qspinlock.c` 的 `queued_spin_lock_slowpath()`，先把 `pending` 置位占住队首，再把当前 CPU 的 MCS 节点挂到 `tail` 指向的链表尾部。

这里的 MCS 节点来自每个 CPU 私有的一份 `qnodes` 数组，等待者挂进队列后只自旋自己节点上的 `node->locked`，而持锁者释放时只负责把下一个节点的 `node->locked` 写成 1，于是等待者之间不再争抢同一个缓存行。

在 qspinlock 之前，Linux 长期使用 ticket spinlock，它用 `owner` 与 `next` 两个计数器发号排队，公平性很好，但所有等待者都在轮询同一个 `owner` 字段，核数一多，这块 cacheline 就在核间持续弹跳；ticket 锁的公平性来自先到先得，可一旦等待队列变长，所有核都在同一条 cacheline 上做原子读，性能会随核数增加而明显下降。

Linux 4.2 在 x86 上率先改用 qspinlock，随后其他架构陆续跟进，队列自旋锁把「公平排队」与「每个等待者自旋本地变量」这两个目标合在了一起。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    subgraph T["ticket lock：所有等待者轮询同一个字段"]
        T1["CPU1 自旋 lock.owner"] --> T2["CPU2 自旋 lock.owner"]
        T2 --> T3["CPU3 自旋 lock.owner"]
    end
    subgraph Q["queued spinlock：每个等待者自旋自己的节点"]
        Q1["CPU1 自旋本地 node.locked"]
        Q2["CPU2 自旋本地 node.locked"]
        Q3["持锁者释放：把队首 node.locked 写成 1"] --> Q1
        Q3 --> Q2
    end
```

图 3 对比了 ticket 锁与 queued 锁的自旋位置，左边所有等待者盯着同一个 `owner` 字段，右边每个等待者只盯着自己节点里的 `locked` 字节。

从上图不难看出，qspinlock 的队列结构把缓存行争用从「N 个核抢一行」降到了「每个核只看自己那一行」，代价是锁字多了一层队列维护逻辑，慢路径也因此比 ticket 锁更长。

那么，为什么自旋锁的临界区里绝对不能睡眠呢？原因在于 `spin_lock()` 在非实时内核里会先调用 `preempt_disable()` 关闭抢占，再把 CPU 交给自旋等待，持锁者如果在这个状态下调用了可能睡眠的函数，就会触发 `BUG: scheduling while atomic`，而等待者也会在关闭抢占的状态下烧掉整个 CPU。

即使持锁者没有触发调度检查，只要它因为等待某个资源而长时间不释放锁，其他核上的等待者也只能持续空转，所以自旋锁的临界区必须遵循「只做短小的内存与寄存器操作」这条纪律，不能调用 `copy_from_user()`、`kmalloc(GFP_KERNEL)`、`mutex_lock()` 这类可能睡眠的函数，需要用内存时只能传 `GFP_ATOMIC`。内核在打开 `CONFIG_DEBUG_ATOMIC_SLEEP` 时会在 `might_sleep()` 处检查抢占计数，让这类错误在测试阶段就带着调用栈暴露出来。

中断上下文带来的约束更严格：如果一把锁会在硬中断处理程序里被获取，那么进程上下文获取它时必须先关掉本地中断，否则会出现「进程上下文拿着锁，硬中断抢占了同一个 CPU，中断处理程序又去拿这把锁」的自锁死局。

```c
/* 与硬中断共享的锁：进程上下文关本地中断并保存状态 */
spin_lock_irqsave(&dev->lock, flags);
/* ... */
spin_unlock_irqrestore(&dev->lock, flags);

/* 与软中断共享的锁：进程上下文关 BH */
spin_lock_bh(&queue->lock);
/* ... */
spin_unlock_bh(&queue->lock);
```

上面两种写法对应两类共享者：`spin_lock_irqsave()` 防的是硬中断，适合同时在硬中断里被获取的锁；`spin_lock_bh()` 只关软中断，防的是进程上下文与 softirq 之间的竞争，在软中断处理程序内部则直接使用 `spin_lock()`。

这里有三条容易踩错的配对规则：`spin_lock_irqsave()` 必须配 `spin_unlock_irqrestore()`，不能配 `spin_unlock_bh()`；`spin_lock_irq()` 隐含假定进入时中断是开的，适合你知道调用路径上不会嵌套关中断的场景；`spin_lock()` 与 `spin_lock_bh()` 也不能混着解，因为一旦恢复的中断状态不匹配，后续代码就会在错误的中断开关状态下运行。带子类的 `spin_lock_nested()` 还能让 lockdep 区分同一组锁在不同层级上的获取顺序，避免把合法的嵌套误判成环。

`local_irq_save()` 与 `local_irq_restore()` 则是更底层的接口，它们只关中断而不拿锁，常用于保护更长的代码段，或者在获取自旋锁之前约定好中断状态。

不过，自旋锁也有自己的性能边界：临界区一旦变长，等待者烧掉的 CPU 时间很快就会超过一次上下文切换的成本；在虚拟化环境里，持锁的 vCPU 如果被宿主机调度出去，其他 vCPU 就会陷入「锁持有者被抢占」的空转，因此 KVM 客户机里出现了 `pvqspinlock` 这样的半虚拟化优化。在 vCPU 数超过物理核数的环境里，自旋等待可能一直持续到调度器把持锁 vCPU 重新放回物理 CPU，这段时间完全是在烧配额，所以虚拟化场景下常常要打开 `CONFIG_PARAVIRT_SPINLOCKS` 让客户机知道自己在自旋。

从实时内核的角度看，`PREEMPT_RT` 在 6.12 合入主线之后，普通 `spinlock_t` 的语义发生了根本变化：它的等待路径可以睡眠，临界区不再是一个不可抢占的原子段，只有 `raw_spinlock_t` 还保持自旋，这也意味着依赖关抢占来保护每 CPU 数据的代码需要改用 `raw_spinlock_t` 或者 `local_lock_t`。同一个驱动在普通内核与实时内核下的锁选择可能要分开审查，不能用一套原子上下文假设覆盖两种配置。

**自旋锁用确定的忙等换掉不确定的上下文切换，这个交易只在临界区足够短且持锁者还能运行时才划算。**

## mutex、rwsem 与 rt_mutex：可以睡眠的锁与优先级继承

当临界区里需要等待磁盘、分配内存、拷贝用户态缓冲区或者获取其他可能睡眠的锁时，自旋锁就不能再用了，内核需要一种「拿不到就睡、放了再叫醒」的锁，这就是 mutex 与 rwsem 的领域。

```c
static DEFINE_MUTEX(dev_mutex);

ssize_t dev_write(struct file *file, const char __user *buf, size_t len)
{
    mutex_lock(&dev_mutex);
    if (copy_from_user(kbuf, buf, len)) {
        mutex_unlock(&dev_mutex);
        return -EFAULT;
    }
    /* ... */
    mutex_unlock(&dev_mutex);
    return len;
}
```

上面这个函数里 `copy_from_user()` 可能触发缺页并睡眠，所以只能放在 mutex 的临界区里；`mutex_lock()` 在无竞争时也只是一次原子比较交换，只有拿不到锁时才会进入慢路径。

mutex 的结构比自旋锁多了一张等待链表，也多了乐观自旋的字段，设计上把「快速路径不加锁、慢速路径才排队」这件事做到了极致。

```c
/* include/linux/mutex.h，简化 */
struct mutex {
    atomic_long_t       owner;      /* 低位是标志，高位是 task_struct 指针 */
    raw_spinlock_t      wait_lock;  /* 保护 wait_list 与 owner 切换 */
    struct optimistic_spin_queue osq; /* 乐观自旋队列 */
    struct list_head    wait_list;
};
```

`owner` 字段把持锁任务的指针与三个标志位压在一起，分别是「有等待者」「需要交接」「待领取」；`mutex_lock()` 的快路径用一次 `atomic_long_try_cmpxchg_acquire()` 把 0 换成当前任务指针，失败后才在 `kernel/locking/mutex.c` 里进入慢路径，把任务挂进 `wait_list` 并释放 CPU。在队列里等待时，慢路径会配合 `MUTEX_FLAG_HANDOFF` 与 `MUTEX_FLAG_PICKUP` 把锁交接给队首等待者，减少新来者插队造成的饥饿。

在真正睡眠之前，mutex 会先尝试一轮乐观自旋：如果 `owner` 指向的任务正在某个 CPU 上运行、而且当前任务不需要调度，就在 `osq` 队列里自旋一会儿，赌持锁者很快释放；如果发现持锁者已经不在 CPU 上，就直接睡眠，避免把 CPU 浪费在一个不知道何时才会被调度的任务上。

这个 `osq` 队列同样是为了避免多个等待者同时轮询 `owner`，它把等待同一个 mutex 的任务组织成一棵基于每 CPU 节点的队列，既保留了短临界区自旋的好处，又不会让所有 CPU 一起争抢 `owner` 这条缓存行。

读多写少的场景里，一把互斥锁会让多个读者完全串行，此时可以使用读写信号量 rwsem，它允许任意多个读者并发持有读锁，但写者必须独占。

```c
/* include/linux/rwsem.h，简化 */
struct rw_semaphore {
    atomic_long_t count;    /* 读者计数与等待者标志 */
    atomic_long_t owner;    /* 写者或独占读者指针 */
    struct optimistic_spin_queue osq;
    raw_spinlock_t wait_lock;
    struct list_head wait_list;
};
```

`down_read()` 与 `down_write()` 是 rwsem 的获取接口，读锁在无写者时只是原子地给 `count` 加一，写锁则要等到读者全部退出；当有写者排队时，新来的读者会被挡在门外，避免写者在读者的洪流里饿死，这条策略由 `kernel/locking/rwsem.c` 里的慢路径维护。

rwsem 最著名的用户是 `mm_struct` 里的 `mmap_lock`，它在 5.8 之前叫 `mmap_sem`；进程的缺页异常拿读锁，`mmap()`、`munmap()`、`mprotect()`、`brk()` 拿写锁，多线程程序里这条锁的读侧竞争经常是 `perf lock` 里最显眼的一行 `&mm->mmap_lock`。在数据库与 JVM 这类多线程进程里，`mmap_lock` 的读侧争用常常和缺页、透明大页整理一起出现，看火焰图时会表现为 `__handle_mm_fault` 路径上的一长串等待。

睡眠锁解决了临界区可以睡眠的问题，却没有解决优先级反转：一个低优先级任务拿着 mutex，被中优先级任务抢占，此时高优先级任务来拿同一把锁，就会在低优先级任务重新运行之前无限期地等下去。

```text
低优先级 L 持锁
中优先级 M 抢占 L 并长时间运行
高优先级 H 等待 L 释放锁，只能排在 M 后面
```

上面这三行就是经典的优先级反转场景，问题不在于 H 要等 L 完成临界区，而在于 H 被迫等了与 L 无关的 M，这在实时系统里会让截止时间直接失守；如果系统里有多个中优先级任务持续运行，H 甚至可能永远等不到 L 被调度，这就是实时系统里必须消除的无界反转。

解决思路是优先级继承：当 H 在锁上等待时，内核把 H 的优先级临时借给持锁者 L，让 L 能够压过 M 尽快跑完临界区并释放锁，释放后把优先级恢复，再把锁交给 H。

内核里实现这套机制的是 `rt_mutex`，它用红黑树维护等待者，并按等待者优先级做链式提升，PI futex 与实时内核里的自旋锁都建立在它之上。

```c
/* include/linux/rtmutex.h，简化 */
struct rt_mutex_base {
    raw_spinlock_t        wait_lock;
    struct rb_root_cached waiters;  /* 按等待者优先级排序 */
    struct task_struct   *owner;
};
```

`rt_mutex_lock()` 在发现锁被占用时，会把 `rt_mutex_waiter` 插进红黑树，并调用 `rt_mutex_adjust_prio_chain()` 沿 `pi_blocked_on` 与 `owner` 组成的链条一路调整 `task->prio`，直到链尾为止；如果链条形成环，实时锁的检测逻辑会返回 `-EDEADLK`，这也是 PI futex 能提供死锁检测的原因。链式提升需要锁住每个任务自己的 `pi_lock`，所以它不是零成本机制，链越长、锁层级越多，一次加锁可能要调整的节点就越多。

普通内核里的 `mutex` 并不做优先级继承，它把选择权交给用户：用户态要让 mutex 具备 PI，需要在创建时设置 `PTHREAD_PRIO_INHERIT`，glibc 会把这种 mutex 映射到 `FUTEX_LOCK_PI`，后面讲 futex 时我们会看到内核如何用 `rt_mutex` 接住它。

**优先级继承消除的是无界的优先级反转，但等待本身和链式提升的开销都还在。**

在 `PREEMPT_RT` 里，优先级继承变成了默认行为：普通 `mutex` 的实现被替换成 `rt_mutex_base`，`spinlock_t` 也变成可睡眠的 PI 锁，硬中断默认线程化，只有 `raw_spinlock_t` 还保留自旋语义；因此实时内核下写锁代码的目的不再是「关抢占」，而是「保护共享数据并允许等待者继承优先级」。普通内核里 `mutex` 不带 PI，实时任务混用普通 `mutex` 与普通 `spinlock` 仍然会引入反转，迁移到实时环境时要按锁的使用方式重新审视一整条路径。

## seqlock、per-CPU 与 RCU：少写多读的三种省法

mutex 与 rwsem 的读者在加锁和解锁时都要修改锁字，即便是读锁，也会在共享缓存行上留下原子操作，核数一多，读侧的开销就会变成瓶颈；对于读多写少的场景，内核准备了三种更省的办法。

第一种是 seqlock，它让读者完全不写共享锁字，只靠一个顺序计数器发现「读的过程中有没有写者动过数据」，如果有就重读。

```c
static seqcount_t sample_seq;
static struct sample_data sample;

void sample_update(const struct sample_data *new)
{
    write_seqcount_begin(&sample_seq);   /* 序号变奇数，写者开始更新 */
    sample = *new;
    write_seqcount_end(&sample_seq);     /* 序号恢复偶数，读者可以重试成功 */
}

void sample_read(struct sample_data *out)
{
    unsigned int seq;
    do {
        seq = read_seqcount_begin(&sample_seq);
        *out = sample;
    } while (read_seqcount_retry(&sample_seq, seq));
}
```

这份代码里 `seqcount_t` 的计数值在写者进入时加一变成奇数，退出时再加一恢复偶数；读者先读一次序号，拷贝数据，再读一次序号，如果两次相同且不是奇数，就说明整个拷贝过程没有写者介入，否则只能重新来过。

写者之间仍然需要互斥，`seqcount_t` 本身只负责通知读者，所以内核更常用的是把 `seqcount_t` 与 spinlock 绑在一起的 `seqlock_t`，写侧调用 `write_seqlock()` 与 `write_sequnlock()`，读侧调用 `read_seqbegin()` 与 `read_seqretry()`。

内核里的典型用户是 `fs/namei.c` 的 `rename_lock`，它保护路径查找对目录项重命名的观察；另一个用户是时间子系统，`jiffies` 与 timekeeping 的读取都依赖顺序计数给读者一个一致的快照，NMI 这类不可屏蔽上下文还会使用 `seqcount_latch_t` 变体。`seqcount_t` 的读者在循环里没有拿任何锁，遇到写者时只是多读一遍，所以在读远多于写的时钟与路径查询里比 rwsem 更轻。

seqlock 的边界也很清楚：读者在写者频繁更新时会不断重试，极端情况下烧掉大量 CPU；被保护的数据最好是可以整体拷贝的定长结构，如果里面含有指向动态对象的指针，`read_seqcount_retry()` 只能发现撕裂，却无法阻止指针指向的对象已经被释放。另一个细节是写者更新期间读者看到的是撕裂值，所以被保护的成员不能包含需要解引用或者需要校验的指针，除非读者在重试成功后只使用自己手里的副本。

**seqlock 把等待的成本从读者转移到写者：读者永远不阻塞，代价是撞上写者时只能把整段读取重做一遍。**

第二种办法是 per-CPU 变量：既然多个核争抢同一个计数器会打爆缓存行，那就让每个 CPU 各写各的副本，读取总量时再把所有副本加起来。

```c
static DEFINE_PER_CPU(unsigned long, softirq_count);

/* 当前 CPU 上的一条带 %gs 前缀的加一指令，不需要锁 */
this_cpu_inc(softirq_count);

/* 汇总时要遍历所有可能的 CPU，读到的是近似快照 */
for_each_possible_cpu(cpu)
    total += per_cpu(softirq_count, cpu);
```

`DEFINE_PER_CPU()` 为每个可能的 CPU 分配一份变量，`this_cpu_inc()` 访问当前 CPU 的那一份，在 x86 上只需要一条带 `%gs` 段前缀的加一指令，不需要任何锁；由多步指令组成的读改写序列则必须用 `get_cpu_var()`、`put_cpu_var()` 或者 `preempt_disable()` 把当前任务钉在一个 CPU 上。

per-CPU 数据在链接阶段被放进 `__per_cpu_start` 到 `__per_cpu_end` 之间，启动时由 `setup_per_cpu_areas()` 为每个 CPU 复制一份，动态分配则用 `alloc_percpu()` 与 `free_percpu()`；调度器的 `runqueue`、网络栈的 `softnet_data`、RCU 的 `rcu_data` 都是整块结构塞进 per-CPU 区域的例子。

内核还在 per-CPU 之上封装了两类常用对象：`percpu_counter` 把频繁的计数先累加在每 CPU 的批次里，定期把差值汇入全局计数，`percpu_counter_sum()` 才能拿到精确值；`percpu_ref` 把引用计数拆到每 CPU，专门服务于 cgroup 这类需要高性能生命周期管理的对象。这类封装的共同点是把「全局精确」换成「本地快速加汇总」，让读多写少的统计不再成为瓶颈。

per-CPU 变量的边界在于一致性：读取单个 CPU 的副本是精确的，读取全局总和却不是原子快照，而且在 CPU 数很多时求和本身就是 O(N) 的遍历；另外，如果一个 per-CPU 变量会被其他 CPU 远程读取，最好用 `____cacheline_aligned` 把它和别的变量隔开，避免远程读取顺手把相邻变量的缓存行一起拉走。`percpu_counter` 的 `batch` 参数决定每个 CPU 累积多少个增量才汇总一次，batch 越大写越快，但读到的总数与真实值偏差也越大。

**per-CPU 变量的本质是把一个共享计数器拆成 N 个私有副本，用读时的求和成本换掉写时的缓存行争用。**

第三种办法是 RCU（Read-Copy-Update），它把「读多写少」这件事推到了极致：读者不进临界区加锁，也不修改任何共享计数，写者先复制一份新数据并原子地发布指针，再等一个宽限期，最后回收旧数据。

```c
static struct node __rcu *global_ptr;
static DEFINE_MUTEX(update_lock);

/* 读者：只读指针与字段，不修改任何共享状态 */
rcu_read_lock();
p = rcu_dereference(global_ptr);
value = p ? p->value : -1;   /* 临界区内 p 不会被释放 */
rcu_read_unlock();

/* 写者：先发布新节点，等宽限期结束后再释放旧节点 */
new->value = value;
mutex_lock(&update_lock);
old = rcu_dereference_protected(global_ptr, lockdep_is_held(&update_lock));
rcu_assign_pointer(global_ptr, new);
mutex_unlock(&update_lock);
synchronize_rcu();
kfree(old);
```

上面这份代码里，读者侧只做了一次指针读取与一次字段访问，没有写任何共享数据；写者侧先给新节点填好字段，再用 `rcu_assign_pointer()` 把指针发布出去，接着调用 `synchronize_rcu()` 等待宽限期，最后才释放旧节点。

`__rcu` 是给 sparse 检查器看的标注，`rcu_dereference()` 会在读取指针时加上依赖顺序，保证读者拿到指针后能看到写者填好的字段；`rcu_assign_pointer()` 则在发布指针时提供释放语义，防止新节点的初始化被重排到指针赋值之后。

宽限期是 RCU 的核心概念：它并不关心某一个具体读者，而是等待所有在宽限期开始之前就已经进入读侧临界区的 CPU 或任务都离开临界区；此后新进入的读者只会看到新指针，旧指针再也不会被任何人拿到，写者就可以安全回收了。

在 `TREE_RCU` 实现里，每个 CPU 有一份 `rcu_data`，它们被组织成一棵 `rcu_node` 树，由 `rcu_preempt`（或统一后的 GP kthread）驱动宽限期；每个 CPU 通过上下文切换、返回用户态、进入空闲或者显式解锁来报告一次静止状态，所有 CPU 都报告过之后宽限期才结束。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant W as 写者
    participant R as 读者 A
    participant GP as 宽限期
    participant CB as 回调回收
    R->>R: rcu_read_lock()
    R->>W: 读到旧指针 old
    W->>W: 分配 new 并 rcu_assign_pointer 发布
    W->>GP: synchronize_rcu 或 call_rcu
    loop 每个 CPU 报告静止状态
        GP->>GP: 等待已有读者离开临界区
    end
    R->>R: rcu_read_unlock() 后通过静止状态
    GP-->>W: 宽限期结束
    W->>CB: 执行回调或 kfree(old)
```

图 4 画出了 RCU 的一次完整回收：写者发布新指针之后不能立刻释放旧对象，必须等到宽限期结束，而宽限期要等所有在发布之前进入临界区的读者离开。

如上图所示，读者 A 在写者发布新指针之前就已经拿到了旧指针，它只要还在 `rcu_read_lock()` 与 `rcu_read_unlock()` 之间，写者就不能释放旧节点；如果写者不想阻塞等待，可以用 `call_rcu(&old->rcu, free_node)` 把释放动作登记成回调，由宽限期结束后的回调用 `kfree_rcu(old, rcu)` 或者自定义函数完成回收。在可抢占 RCU 配置下，如果读者在临界区里睡眠，调度器会在上下文切换时发现 `rcu_read_lock_nesting` 非零并打印告警，宽限期也会因为该任务没有报告静止状态而卡住。

宽限期结束后，回调会在软中断上下文里由 `rcu_core()` 批量执行，如果系统有大量回调堆积，可以用启动参数 `rcu_nocbs=` 把回调处理卸载到 `rcuog`、`rcuop` 这组每 CPU 内核线程上，避免软中断拖慢网络与调度路径。

RCU 还有几个变体需要分清：`synchronize_rcu()` 是阻塞等待宽限期，不能用在原子上下文；`synchronize_rcu_expedited()` 通过发送 IPI 强制各 CPU 快速报告静止状态，适合对延迟敏感但可以接受一定 CPU 干扰的路径；SRCU 则允许读者在临界区里睡眠，代价是读侧要多做几次计数操作。`synchronize_rcu_expedited()` 能把宽限期从毫秒级压到更短，但 IPI 会打断正在运行的 CPU，因此只适合启动、配置更新这类低频路径。

在较新的内核里，早期的 RCU-bh 与 RCU-sched 等 flavor 已经逐步合并，日常写代码时最常面对的是普通 RCU、SRCU 与 `tasks RCU`；无论哪一种，读者都不能在经典 RCU 的临界区里睡眠，否则宽限期会一直等下去，调度器会打出「sleeping function called from invalid context」或者 RCU stall 的告警。回调也不是无限缓冲的：当 `call_rcu()` 的提交速度长期高于回收速度时，旧对象会一直占着内存，严重时表现为 RCU 回调积压和内存水位上升。

**RCU 用延迟回收换掉了读者侧的锁，代价是写者必须等得起一个宽限期。**

内核里的 RCU 用户随处可见：`fs/file.c` 的文件描述符表用 `rcu_assign_pointer()` 发布新数组并通过 `call_rcu()` 释放旧数组，`fs/namei.c` 的路径查找会在 RCU-walk 模式下无锁地遍历 dentry，`fs/eventpoll.c` 也用 `call_rcu()` 回收 `epitem`；你在 [[Linux/文件系统与存储/02 VFS 虚拟文件系统——超级块、inode、dentry 与 file|VFS]] 那一篇里看到的 dentry 快速查找，背后就是这套机制。

把前面几种原语放在一张表里对照，它们各自的等待方式与代价就更清楚了。

| 原语 | 等待方式 | 可用上下文 | 读侧开销 | 写侧与回收代价 | 典型场景 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 原子操作与屏障 | 忙等重试 | 任意上下文 | 单次原子访问 | 竞争时缓存行争用 | 单字计数、标志、条件更新 |
| 自旋锁 | 本地节点自旋 | 硬中断与软中断 | 写锁字 | 关抢占或关中断 | 极短临界区、中断共享数据 |
| mutex | 睡眠等待 | 仅进程上下文 | 写 owner 字段 | 一次上下文切换 | 可睡眠的互斥临界区 |
| rwsem | 睡眠或乐观自旋 | 仅进程上下文 | 原子加读计数 | 写者独占、读者排队 | 读多写少、mmap_lock |
| seqlock | 读者不等待，冲突重试 | 读者可在中断，写者不睡眠 | 两次读序号 | 读者重试与写者串行 | 小快照、时间与路径信息 |
| per-CPU | 无等待 | 任意上下文 | 本地私有副本 | 全局求和与内存占用 | 统计计数、每 CPU 数据结构 |
| RCU | 读者不等待，写者等宽限期 | 读者不可睡眠 | 仅读指针 | 宽限期延迟与回调内存 | 读多写少、指针替换 |

这张表最需要留意的是「等待方式」这一列：自旋锁让等待者烧 CPU，mutex 与 rwsem 让等待者睡下去，seqlock 与 RCU 则把等待成本转给了写者或者重试的读者，而 per-CPU 干脆把共享拆成了私有。

最后要提醒的是，RCU 的读者虽然快，但宽限期并不是免费的：一个长期占着 CPU 且不进入静止状态的内核循环会让宽限期卡住，回调队列堆积会吃掉内存，`rcu_barrier()` 则在模块卸载时用来等待所有已登记的回调执行完毕。

## futex：用户态锁的内核慢路径

内核里的这些原语解决的是内核自己的并发问题，而用户态程序同样需要锁，如果每次 `pthread_mutex_lock()` 都进一次内核，无竞争的锁也会付出系统调用和上下文切换的代价，futex 就是为解决这个矛盾而生的。

futex（Fast Userspace Mutex）的核心思想是：锁的状态放在用户态一个 32 位整数里，没有竞争时完全在用户态用原子指令完成，只有确实需要睡眠等待时，才通过 `futex()` 系统调用进入内核。

```c
/* 一个最小的 futex 互斥锁，展示协议而非生产实现 */
static _Atomic int lock_word;

void my_lock(void)
{
    int expected = 0;
    if (atomic_compare_exchange_strong(&lock_word, &expected, 1))
        return;   /* 无竞争：一条 CAS 指令完成 */
    while (atomic_exchange(&lock_word, 2) != 0)
        syscall(SYS_futex, &lock_word, FUTEX_WAIT_PRIVATE, 2, NULL, NULL, 0);
}
void my_unlock(void)
{
    if (atomic_exchange(&lock_word, 0) == 2)
        syscall(SYS_futex, &lock_word, FUTEX_WAKE_PRIVATE, 1, NULL, NULL, 0);
}
```

这段代码里的 `lock_word` 有三个状态：0 表示空闲，1 表示已加锁但没有等待者，2 表示已加锁且有人在等；加锁失败的线程先把状态改成 2，再用 `FUTEX_WAIT_PRIVATE` 告诉内核「当前值是 2 时让我睡」，解锁时如果发现旧值是 2，就调用 `FUTEX_WAKE_PRIVATE` 叫醒一个等待者。

glibc 的 `pthread_mutex_t` 走的正是这套协议：快路径内联在用户态做一次 CAS，失败后进入 `lll_lock_wait` 做有限的自旋，然后设置等待标记并调用 `FUTEX_WAIT_PRIVATE`；解锁快路径是一次原子交换，只有发现存在等待者时才调用 `FUTEX_WAKE_PRIVATE`。

那么，内核怎么知道该把等待者挂到哪个队列上呢？答案是按 futex 地址计算哈希键，再按哈希桶组织等待队列，每个等待者在桶里对应一个 `futex_q` 节点。

```c
/* kernel/futex/core.c，简化 */
struct futex_hash_bucket {
    atomic_t waiters;
    spinlock_t lock;
    struct plist_head chain;   /* 按优先级组织的等待队列 */
} ____cacheline_aligned_in_smp;

struct futex_q {
    struct plist_node list;
    struct task_struct *task;
    struct futex_hash_bucket *hb;
    union futex_key key;
    struct futex_pi_state *pi_state;
};
```

内核通过 `get_futex_key()` 算出键：私有 futex 用「地址空间 + 虚拟地址」做键，共享 futex 用「inode + 文件内偏移」做键，这样才能区分不同进程映射的同一块共享内存；哈希桶的数量按 CPU 数分配，远少于进程中 futex 地址的数量，所以哈希冲突是常态，但每个桶的自旋锁保护的是桶内链表而不是用户数据。桶锁只在入队、出队和值检查时短暂持有，平时等待者都在自己的 `futex_q` 上睡眠，不会去争抢桶锁。

`FUTEX_WAIT` 的原子性是整套机制的关键，我们把它拆成四步看。

```text
1. 锁定哈希桶的 spinlock，读取用户地址上的当前值
2. 如果当前值不等于预期的 val，解锁并返回 -EAGAIN
3. 否则把 futex_q 挂进桶内 plist，设置任务状态为 TASK_INTERRUPTIBLE
4. 释放桶锁，调用 schedule() 睡眠；被唤醒后返回 0，超时返回 -ETIMEDOUT
```

上面四步里，第一步到第三步全程持有桶锁，这意味着任何 `FUTEX_WAKE` 都无法在等待者完成入队之前插进来；而用户态在调用 `FUTEX_WAIT` 之前可能已经把锁状态改掉，内核在桶锁下重新读值并比较，正是为了把「刚检查完锁又变了」的竞态挡在睡眠之前。

换句话说，用户态检查锁值、修改锁状态、调用 `FUTEX_WAIT` 这三件事并没有原子地绑定在一起，内核能保证的是：只要进入 `FUTEX_WAIT` 时值等于预期，那么在此之后的 `FUTEX_WAKE` 一定能看到这个等待者；如果值已经被改掉，就返回 `-EAGAIN` 让用户态重新走一遍加锁循环。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant T as 用户态线程
    participant F as futex 系统调用
    participant B as 哈希桶锁
    participant Q as 等待队列
    T->>T: CAS 失败，把锁字改成 2
    T->>F: FUTEX_WAIT_PRIVATE 期望值 2
    F->>B: spin_lock 桶锁
    F->>F: 重新读取用户地址的当前值
    alt 当前值不等于 2
        F-->>T: 返回 -EAGAIN
    else 当前值等于 2
        F->>Q: 挂入 futex_q 并设置 TASK_INTERRUPTIBLE
        F->>B: 释放桶锁
        F->>F: schedule() 睡眠
        T->>F: FUTEX_WAKE_PRIVATE 叫醒
        F->>Q: 从队列摘除并 wake_up_process
        F-->>T: 返回 0
    end
```

图 5 展示了 `FUTEX_WAIT` 在哈希桶锁下重新检查锁值并挂队的完整过程，值不匹配就直接返回 `-EAGAIN`，匹配才会让任务睡下去。

从上图不难看出，`FUTEX_WAIT` 与 `FUTEX_WAKE` 之间的同步点是每个哈希桶的 `spinlock`，这也是为什么即使大量 futex 散列到同一个桶里，协议依然正确，代价只是同一个桶上的等待与唤醒会相互串行。

除了最基本的等待与唤醒，futex 还提供了几个针对特定场景的操作：`FUTEX_REQUEUE` 与 `FUTEX_CMP_REQUEUE` 可以在不叫醒全部等待者的情况下，把它们从条件变量的 futex 迁移到互斥锁的 futex 上，避免广播时出现惊群；`FUTEX_WAIT_BITSET` 支持按位筛选等待者，绝对超时也通过它来表达。`FUTEX_REQUEUE` 的价值在于广播条件变量时避免把全部等待者叫醒后再让它们一起回到互斥锁上排队，减少一次惊群。

带有优先级继承的版本使用 `FUTEX_LOCK_PI` 与 `FUTEX_UNLOCK_PI`，用户态的锁字不再只是 0、1、2，而是存放持有者 TID 以及 `FUTEX_WAITERS`、`FUTEX_OWNER_DIED` 这些标志位；内核在 `futex_pi_state` 里维护一个 `rt_mutex_base`，等待者按优先级挂进红黑树，持锁者退出时如果发现 `OWNER_DIED`，等待者可以接管锁并做恢复。因为用户态锁字要兼顾 TID 与标志位，PI futex 对 32 位锁字的布局有严格约定，任何用户态写错都会让内核失去对持有者的判断。

因为线程与进程共享同一个 `mm_struct`，私有 futex 才能简单按「mm + 地址」定位等待队列，这也是 [[Linux/进程与调度/07 线程的真相——Linux 为什么没有真正的线程|线程的真相]] 那一篇里提到的线程共享地址空间在同步层面的一个直接后果。

在用户态观测 futex 很直接，`strace` 只会在真正发生竞争的路径上看到 futex 调用，无竞争的锁一条都不会出现。

```bash
$ strace -f -c -e trace=futex ./lock-contention-demo
% time     seconds  usecs/call     calls    errors syscall
 98.12    1.482300        2316       640           futex
100.00    1.482300                  640           total
```

上面这段统计里 `futex` 调用的次数与每次平均耗时，就是锁竞争强度的粗略投影：无竞争时调用次数接近零，一旦大量线程在 `FUTEX_WAIT_PRIVATE` 上停留，调用次数和时间都会明显上升。

futex 的边界同样明确：它只认用户态那 32 位锁字，内核不会校验你写得对不对；`FUTEX_PRIVATE` 只能在同一个地址空间的线程之间使用，跨进程共享内存必须用共享键；默认的 `pthread_mutex_t` 不做优先级继承，实时任务之间仍然可能出现反转，需要显式设置 `PTHREAD_PRIO_INHERIT`；`FUTEX_WAIT` 可能被信号打断返回 `-EINTR`，调用者必须处理。`FUTEX_WAIT` 的超时参数是相对时间，需要绝对时间时要用 `FUTEX_WAIT_BITSET` 搭配 `FUTEX_CLOCK_REALTIME`，否则系统时间调整会让超时行为变得不可预期。

在容器环境里，futex 还会被 CPU 配额放大：如果持有锁的线程所在 cgroup 被 throttling，其他线程在内核里等锁或者睡眠的时间都会一起变长，这类配额与压力信号可以参考 [[云原生/容器运行时与镜像原理/02 资源约束与压力感知——从 Cgroups v1 到 Cgroups v2 统一层级与 PSI|Cgroups 与 PSI]] 那一篇。

**futex 把快路径留在用户态，只把「确实要等」的那一步交给内核队列。**

## 锁竞争与死锁：观测工具、排查路径与边界反例

前面几节把内核与用户态的同步原语走了一遍，现在要把视角切回现场：当一台机器出现 CPU 空转、延迟长尾或者任务卡死时，你该用什么工具确认问题是不是锁，又该沿着什么路径定位到具体的锁与调用栈。

排查锁问题通常分三层：先用 lockdep 这类静态检查确认锁的使用规则有没有错，再用 lock_stat、perf lock、bpftrace 找出真实发生的竞争与等待，最后用 watchdog、hung task 与 SysRq 抓取已经卡死的现场。

第一层是 lockdep，它在 `CONFIG_PROVE_LOCKING` 下构建一张锁依赖图，每次按顺序获取锁时都检查会不会形成环，也会检查一把锁是否在中断上下文与进程上下文里以不一致的中断状态被获取。

```text
WARNING: possible circular locking dependency detected
6.6.0-rc4 #1 Not tainted
kworker/1:2/114 is trying to acquire lock:
ffff88810a3c1e40 (&dev->lock){+.+.}-{3:3}, at: dev_ioctl+0x2c/0x4a0
but task is already holding lock:
ffff88810a3c1e60 (&queue->lock){-.-.}-{2:2}, at: enqueue_job+0x18/0x80
which lock already depends on the new lock.
```

上面这段 dmesg 里最关键的是最后一行 `which lock already depends on the new lock`，它表示当前锁序与系统里某条已有路径的锁序相反，一旦两条路径并发就可能形成 ABBA 死锁；花括号里的符号是 lockdep 记录的锁类别与上下文使用历史，和死锁判断本身无关。

lockdep 的输出不是「现在一定死锁了」，而是「存在一条可能死锁的路径」；它也会因为同一把锁在不同对象上重复初始化而产生误报，这时需要用 `lockdep_set_class()` 给锁分组，用 `lockdep_assert_held()` 声明某个位置必然持锁，让检查器知道你的意图。遇到误报时与其直接关掉 lockdep，不如先用这些注解把锁的真实类别与持有关系描述清楚，再判断告警是否成立。

lockdep 的开销很大，多数通用发行版内核默认关闭它，只在 `CONFIG_DEBUG_SPINLOCK`、`CONFIG_DEBUG_MUTEXES`、`CONFIG_PROVE_LOCKING` 这些调试配置里打开；开启后可以读取 `/proc/lockdep` 与 `/proc/lockdep_stats` 查看追踪到的锁类数量与依赖深度。

第二层是锁统计，`CONFIG_LOCK_STAT` 会在 `/proc/lock_stat` 里为每个锁类记录竞争次数、等待时间与持锁时间，适合在内核已经开启这个选项时做粗粒度排查。

```bash
$ echo 1 > /proc/sys/kernel/lock_stat
$ head -5 /proc/lock_stat
                              class name    con-bounces    contentions   waittime-min   waittime-max waittime-total   waittime-avg    acq-bounces   acquisitions   holdtime-min   holdtime-max holdtime-total   holdtime-avg
              &mm->mmap_lock                    512           1024          0.10          45.00        5120.00          5.00             2048           8192          0.05          12.00       2048.00       0.25
```

上面这一行里，`con-bounces` 表示缓存行被多个 CPU 来回争抢的次数，`contentions` 表示真正进入慢路径的竞争次数，`waittime-*` 是等待时间分布，`holdtime-*` 是持锁时间分布；统计数据按锁类聚合，字段顺序可能随内核版本略有差异。`/proc/lock_stat` 的统计会一直累积，观察前最好先记一个基线，过一段时间再读一次做差值，而不是直接拿开机以来的累计值下结论。

第三层是动态追踪，较新的 perf 提供了 `perf lock` 子命令，它用内核的锁事件 tracepoint 记录 acquire、contended、release 等事件，再离线聚合出等待时间与竞争栈。

```bash
$ perf lock record -a -- sleep 5
$ perf lock report
$ perf lock contention -a
```

上面这三条命令分别完成采样与聚合：`perf lock record` 在 5 秒窗口内记录全机的锁事件，`perf lock report` 给出按锁类汇总的获取次数、竞争次数、平均等待与持锁时间，`perf lock contention` 则直接按竞争等待时间排序，并可以带上调用栈定位到具体代码路径。

这些命令依赖内核开启锁事件 tracepoint，采集前可以先执行 `perf list | grep -E 'lock:(lock_|contention_)'` 确认事件存在；内核 5.17 引入 `lock:contention_begin` 与 `lock:contention_end` 之后，`perf lock contention` 才能直接输出带调用栈的竞争时间，而旧的 `perf lock record` 更偏向按事件做统计。

当内核没有 perf 锁事件或者你需要更细的自定义时，bpftrace 可以直接挂在锁函数上，下面两个脚本分别统计 mutex 慢路径的等待分布与 qspinlock 慢路径的调用栈。

```bash
# 按调用栈统计 mutex 等待超过 10 微秒的场景
bpftrace -e '
kprobe:mutex_lock { @start[tid] = nsecs; }
kretprobe:mutex_lock /@start[tid]/ {
    $d = nsecs - @start[tid];
    if ($d > 10000)
        @wait[comm, kstack(5)] = hist($d);
    delete(@start[tid]);
}'
# 统计自旋锁进入 queued 慢路径的热点栈
bpftrace -e 'kprobe:queued_spin_lock_slowpath { @[kstack(6)] = count(); }'
```

上面第一段脚本记录每个线程进入 `mutex_lock()` 到返回的时间，超过 10 微秒才记入直方图，因为短临界区的正常获取也会消耗时间但不需要关心；第二段脚本统计哪些调用栈触发了 `queued_spin_lock_slowpath()`，自旋锁的等待不会出现在 off-CPU 栈里，只能通过慢路径入口来观察。需要注意被跟踪的函数必须是内核符号表里真实存在的符号，静态内联或者被优化掉的函数挂不上 kprobe，采集前要先用 `/proc/kallsyms` 确认名字。

读这些结果时要注意两类等待的区别：mutex、rwsem、futex 的等待会让任务进入睡眠，所以会出现在 `offcputime-bpfcc -k 5` 这类 off-CPU 分析里；自旋锁的等待是 CPU 上的忙等，只会表现为 CPU 占用升高和 `queued_spin_lock_slowpath()` 的调用次数，把这两类混在一起看就会得出错误的结论。

关于锁的 CPU 热点与调用栈采样，你可以沿着 [[Linux/性能工程/04 CPU 性能分析——perf、火焰图与热点定位|CPU 性能分析]] 与 [[Linux/性能工程/03 eBPF 与动态追踪——kprobe、tracepoint 与 OFF-CPU 分析|eBPF 与动态追踪]] 两篇继续深入，本文只保留与锁相关的入口。

如果锁已经造成了系统卡死，watchdog 与 hung task 机制会把第一现场留在 dmesg 里，常见的三类现场分别是软锁死、硬锁死与 D 状态任务。

软锁死来自 CPU 在内核里长时间不进入调度，通常是关抢占后死循环或者中断风暴，默认 `watchdog_thresh` 为 10 秒，超过约两倍阈值就会打印 `watchdog: BUG: soft lockup`；硬锁死来自 NMI watchdog 发现 CPU 长时间不响应中断，通常意味着关中断后死循环或者中断被长期屏蔽；hung task 则是在 `hung_task_timeout_secs`（默认 120 秒）内一直处于 D 状态的任务。

```bash
$ ps -eo pid,stat,wchan:32,comm | awk '$2 ~ /^D/'
  1042 D    mutex_lock         app-worker
$ cat /proc/1042/task/1042/stack
[<0>] __mutex_lock+0x1c0/0x6a0
[<0>] dev_ioctl+0x2c/0x4a0
# echo l > /proc/sysrq-trigger   # 所有 CPU 的调用栈
# echo w > /proc/sysrq-trigger   # D 状态任务
# echo d > /proc/sysrq-trigger   # 各任务持锁情况
```

上面几条命令对应现场取证的三个入口：`wchan` 告诉你任务卡在哪个内核函数上，`/proc/<pid>/stack` 给出完整内核栈，SysRq 的 `l`、`w`、`d` 分别输出所有 CPU 的 NMI 回溯、D 状态任务列表与各任务持锁情况（后者需要 lockdep 支持）；读取 `/proc/<pid>/stack` 需要 `CONFIG_STACKTRACE` 与相应权限，容器里的任务往往要在宿主机上才能看到完整的内核栈。

把常见的死锁与卡死场景收拢一下，它们大致是下面这几种形态。

- ABBA 锁序：两条路径以相反顺序获取同一对锁，lockdep 会在运行到其中一条时提前告警。
- 中断自锁：进程上下文用 `spin_lock()` 保护一把硬中断也会拿的锁，本地中断抢入后在同一个 CPU 上再次请求它。
- 软中断自锁：进程上下文用 `spin_lock()` 保护一把 softirq 也会拿的锁，中断返回时 softirq 在同一个 CPU 上再次请求它。
- 睡眠违规：持有自旋锁后调用 `kmalloc(GFP_KERNEL)`、`copy_to_user()` 或者获取 mutex，触发调度检查或者递归回收。
- RCU 长读侧：读者在 `rcu_read_lock()` 里睡眠或者死循环，宽限期停滞并最终报 CPU stall。
- 虚拟化与配额：持锁 vCPU 被宿主机抢占，或者持锁线程所在 cgroup 被 CPU 配额节流，等待者只能干等。

上面这些场景有一个共同点：要么等待关系里出现了环，要么持锁者被放进了无法继续推进的状态；前者靠锁序与 lockdep 预防，后者靠上下文纪律与调度隔离避免。

**死锁的本质不是锁不够多，而是等待关系里出现了环，或者持锁者被放进了无法继续执行的状态。**

把观测工具放在一张表里对照，选择时会更清楚每个工具能回答什么问题。

| 工具 | 依赖与前提 | 回答的问题 | 主要开销 | 适用场景 |
| :--- | :--- | :--- | :--- | :--- |
| lockdep | `CONFIG_PROVE_LOCKING` 等调试选项 | 是否存在潜在锁序反转与上下文误用 | 高，通常仅供调试内核 | 开发、测试与预发环境验证锁规则 |
| `/proc/lock_stat` | `CONFIG_LOCK_STAT` | 每个锁类的竞争次数与等待、持锁时间 | 中，按锁类聚合 | 内核已开启锁统计时快速定位热点锁 |
| `perf lock` | 锁事件 tracepoint 与较新 perf | 按等待时间排序的锁热点与调用栈 | 中到高，逐事件采样 | 全机锁竞争与持锁时间分析 |
| bpftrace | kprobe 与 root 权限 | 自定义慢路径统计、等待直方图 | 可控，取决于挂载点频率 | 精确到函数与调用栈的定向排查 |
| watchdog | 内核定时器与 NMI | CPU 是否软锁死或硬锁死 | 低，常驻后台 | 卡死现场回溯与告警 |
| hung task | `CONFIG_DETECT_HUNG_TASK` | 哪些任务长期处于 D 状态 | 低，按超时检查 | 死锁与 IO 卡死的发现 |

这张表里 lockdep 与后五个工具的目标完全不同：lockdep 回答「程序有没有违反锁的规则」，后面的工具回答「哪把锁在什么时候等了多久」，不要指望用 lockdep 找性能热点，也不要指望用 perf lock 发现潜在的死锁。

最后，我们还要交代几条边界与反例，避免把同步原语当成可以随意替换的积木。

第一条反例是「无锁一定比有锁快」：原子操作在竞争时同样会让缓存行在核间弹跳，seqlock 的读者在写者密集时可能反复重试，RCU 虽然让读者无锁，却把成本转移到了宽限期的延迟与回调回收的内存占用上。

第二条反例是「锁粒度越小越好」：把一把锁拆成很多把，往往意味着更多的加解锁往返、更多的缓存行争用和更复杂的锁序，内核里更常见的优化是先用 per-CPU、RCU 或者 seqlock 做数据分区，再把剩下的真正互斥部分收敛到少数几把锁。

第三条边界是工具本身的能力：lockdep 只能发现可能的死锁，不会告诉你哪把锁慢；`perf lock` 与 bpftrace 依赖内核配置与 symbol，采样频率与开销之间永远有取舍；生产环境里通常关闭 lockdep，只在复现环境开启，现场问题则优先靠 `wchan`、`/proc/<pid>/stack`、dmesg 与 sysrq 取证。

第四条边界是实时与虚拟化环境带来的语义变化：`PREEMPT_RT` 让 `spinlock_t` 可以睡眠，旧的临界区假设需要重新审查；虚拟化里的 vCPU 抢占与容器里的 CPU 配额节流，会让持锁者停摆而等待者继续空等，这类调度与隔离问题可以接着读 [[Linux/性能工程/06 CPU 调度延迟与隔离——实时性、亲和性与 cgroup CPU|CPU 调度延迟与隔离]] 那一篇。容器里的 CPU 配额、cgroup 的 `cpu.max` 与 KVM 的 vCPU 超分都会改变持锁者的运行时机，锁竞争的现场要同时结合调度与隔离来看。

理解了这些原语的机制、代价与失效条件，你才能在下一次看到 `perf lock` 里一条 `&mm->mmap_lock` 的等待飙升，或者 dmesg 里一行 `soft lockup` 时，判断该改锁、改数据分区，还是改调度与隔离策略。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 内核同步与锁的完整谱系，以及它们在用户态 futex 与观测工具上的投射。

回顾整条主线，我们先从 `counter++` 的丢失更新出发，看到编译器重排与 CPU 存储缓冲如何让消息发布出错，于是有了 `READ_ONCE`、`WRITE_ONCE`、内存屏障与原子操作这一层底座；接着我们拆开自旋锁，理解了 ticket 锁到 qspinlock 的演进、关抢占与关中断的纪律，以及为什么临界区里不能睡眠；然后转向可以睡眠的 mutex、rwsem 与 rt_mutex，看清乐观自旋、读者写者策略与优先级继承各自解决什么问题。

再往下，我们看到 seqlock、per-CPU 与 RCU 如何用不同的方式把读侧从锁的争用里解放出来，也看到了它们各自的代价：读者重试、全局求和与宽限期延迟；接着我们下沉到用户态 futex，拆开了 `FUTEX_WAIT` 在哈希桶锁下检查锁值并挂队的原子性，以及它与 `pthread_mutex_t`、PI futex 的关系。

最后，我们把视角拉回排障现场，沿着 lockdep、`/proc/lock_stat`、`perf lock`、bpftrace、watchdog 与 hung task 走了一遍，也给出了无锁不一定快、锁粒度不是越小越好这些反例。

**同步原语没有绝对的优劣，区别只在于把等待、唤醒与回收的成本放在了哪一侧。**

进程与调度这个专栏到这里告一段落，从进程的本质、调度器演进一路走到同步与锁，你已经具备理解内核并发机制的基础；接下来可以沿着性能工程专栏继续，把这里学到的锁竞争观测方法放进真实的延迟与吞吐分析里，先从观测体系与 CPU 性能分析两篇入手会更容易接上前面讲过的内存屏障与缓存行争用。

## 参考资料

1. Linux Kernel Documentation, *Linux-Kernel Memory Model*: https://docs.kernel.org/tools/memory-model.html
2. Linux Kernel Documentation, *Lock types and their rules*: https://docs.kernel.org/locking/locktypes.html
3. Linux Kernel Documentation, *What is RCU?*: https://docs.kernel.org/RCU/whatisRCU.html
4. Linux Kernel Documentation, *Lock Statistics* 与 *Lock Dependency Validator*: https://docs.kernel.org/locking/lockstat.html
5. Linux man-pages, *futex(2)* 与 *futex(7)*: https://man7.org/linux/man-pages/man2/futex.2.html
6. Ulrich Drepper, *Futexes Are Tricky*: https://www.akkadia.org/drepper/futex.pdf
7. Paul E. McKenney, *Is Parallel Programming Hard, And, If So, What Can You Do About It?*: https://www.kernel.org/pub/linux/kernel/people/paulmck/perfbook/perfbook.html
8. Linux Kernel 源码, `kernel/locking/`、`kernel/futex/`、`kernel/rcu/`、`include/linux/seqlock.h`: https://github.com/torvalds/linux/tree/master/kernel/locking
