---
title: "06 OOM Killer：内存耗尽时内核如何做出生死抉择"
date: 2026-12-21
tags: [Linux, 内存管理, cgroups, 容器, 故障排查]
keywords: [OOM Killer, oom_badness, oom_score, oom_score_adj, oom_reaper, memcg OOM, memory.max, memory.high, memory.events, memory.oom.group, panic_on_oom, oom_kill_allocating_task, OOMKilled, exit 137, overcommit, 内存碎片, PSI]
aliases: [OOM Killer, Out of Memory, OOM 分数, 容器 OOM, memcg OOM]
---

# 06 OOM Killer：内存耗尽时内核如何做出生死抉择

**摘要：**

在上一篇文章里，我沿着 Swap 的换入换出路径讲完了内存回收的最后一段，看到内核如何用磁盘空间换取物理页，而今天要处理的是回收彻底失败之后的那个时刻：所有可用页都被耗尽，直接回收找不到可回收页，内存紧缩也凑不出请求的连续块，内核只能在分配路径上挑一个进程杀掉。本文把这条判决链拆成可验证的几段，先沿着 `__alloc_pages_slowpath` 走一遍分配失败后的降级阶梯，再看 `oom_badness` 如何用 RSS、swap 页与页表的和作分子、用整机内存或 cgroup 限额作分母，并把 `oom_score_adj` 作为加法偏置叠加进分数，接着对比全局 OOM 与 memcg OOM 在入口、候选集与分母上的差异，解释 `-1000` 为什么是排除而不是低分、`/proc/<pid>/oom_score` 为什么不能直接预测容器里的名次，然后落到 `memory.max`、`memory.high`、`memory.events`、`OOMKilled` 与退出码 137 的容器现场，最后讨论内存碎片、overcommit、swap 与 `mlock` 这些容易让人误判的边界，并给出一套从 `dmesg` 取证到配置顺序的处置方法。

## 最后一层防线：一次内存分配如何走到 OOM

在上一篇文章 [[Linux/内存管理/05 Swap机制：磁盘充当内存的代价与边界|Swap 机制]] 中，我为你详细讲解了内核如何把匿名页换出到磁盘、又如何在缺页时把它们换回来，而今天我们要看的是这套机制也救不了场的那一步：当回收与换出都无法腾出内存时，内核如何决定让哪个进程退出。

设想一台 64 GiB 物理内存、8 GiB swap 的节点，上面跑着 systemd 托管的 MySQL 和一个 `limits.memory=8Gi` 的 Java 容器，凌晨三点 `dmesg` 里出现了一段以 `java invoked oom-killer` 开头的日志。

```text
[58291.412337] java invoked oom-killer: gfp_mask=0x140cca(GFP_HIGHUSER_MOVABLE|__GFP_COMP), order=0, oom_score_adj=0
[58291.412344] CPU: 7 PID: 28672 Comm: java Not tainted 6.6.32 #1
[58291.412350] Call Trace:
[58291.412356]  __alloc_pages_slowpath.constprop.0+0x8f1/0x9d0
[58291.412362]  __alloc_pages+0x1f2/0x240
[58291.412368]  handle_mm_fault+0xcb8/0x1220
[58291.413201] oom-kill:constraint=CONSTRAINT_NONE,nodemask=(null),cpuset=/,mems_allowed=0,global_oom,task_memcg=/kubepods.slice/kubepods-burstable.slice/cri-containerd-3a9e.scope,task=java,pid=28672,uid=1000
[58291.413210] Out of memory: Killed process 28672 (java) total-vm:25165824kB, anon-rss:18874368kB, file-rss:1048576kB, shmem-rss:0kB, UID:1000 pgtables:49152kB oom_score_adj:0
[58291.413890] oom_reaper: reaped process 28672 (java), now anon-rss:18432kB, file-rss:1048576kB, shmem-rss:0kB
```

这段日志里有三个容易读错的地方：第一行 `java invoked oom-killer` 的主语只是「发起这次内存分配、发现拿不到页的那个进程」，它是触发者，未必是最终被判死的对象；第二行里的 `global_oom` 与 `constraint=CONSTRAINT_NONE` 才决定了这次判决的范围是整台机器，那个 8 GiB 的容器限额并没有参与分母；最后的 `Killed process` 与 `oom_reaper` 才是判决结果与执行结果。

如果把场景换一下，宿主机整体还剩几十 GiB 可用，但 Java 容器自己越过了 `memory.max=8Gi`，日志里的约束会变成 `constraint=CONSTRAINT_MEMCG` 与 `oom_memcg=/kubepods.slice/...`，分母缩小到 8 GiB，候选集缩小到那个 cgroup 里的进程，同一个进程、同一份内存在这两种场景下的名次可以完全不同，这就是本篇要讲透的第一条主线。

那么，内核为什么一定要杀一个进程，而不能像有些系统那样只让 `malloc` 返回失败呢？把选项摆出来看，操作系统其实只有三条路，而每一条都有人要付代价。

第一条路是拒绝分配，让应用看到 `malloc()` 返回 NULL 或 `mmap()` 返回 `ENOMEM`，这在语义上最干净，可现实里大多数程序的分配失败路径从未被认真测试过，一个没检查返回值的 `malloc` 后面紧跟着解引用，崩溃现场往往比 OOM 更难查。

更麻烦的是内核内部有大量分配根本不允许失败，中断上下文、持有自旋锁的路径、某些写回路径都要求「一定要拿到页」，这类请求如果失败，内核除了 `panic` 没有别的选择，因此把失败全部推回去并不能让系统更稳定。

第二条路是挂起等待，暂停新的分配，等某个进程自己退出把内存还回来；问题是内存回收没有外部救援，等内存的进程可能正拿着别人需要的锁，而持有内存的进程又在等这把锁，系统会停在一个没有超时的等待里，既不前进也不退出。

第三条路才是主动杀死一个进程，挑一个牺牲者回收它的页，让其余进程继续运行；Linux 选的是这条，并且把它做成了一段嵌在分配路径里的代码，而不是一个常驻守护进程，所以它没有调度实体、不占内存，只在回收手段全部失效的那一刻被调用一次。

这个选择背后是 Linux 一条很清楚的取向：系统整体的可用性优先于个别进程的生存，代价则藏得很深——被杀的进程不知道自己是在替谁死，运维看到的也常常只是一次服务重启。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["进程申请物理页：缺页异常或内核分配"] --> B{"快速路径：伙伴系统能拿到满足 order 的页？"}
    B -->|"能"| Z["分配成功"]
    B -->|"不能"| C["唤醒 kswapd，后台回收"]
    C --> D{"重试快速路径成功？"}
    D -->|"成功"| Z
    D -->|"失败"| E["直接回收：扫描 LRU、回写脏页、尝试换出匿名页"]
    E --> F{"回收有进展或拿到页？"}
    F -->|"有进展"| D
    F -->|"无进展"| G["内存紧缩：迁移可移动页，凑出高阶连续块"]
    G --> H{"紧缩后拿到页？"}
    H -->|"拿到"| Z
    H -->|"没拿到"| I{"本次分配允许触发 OOM？"}
    I -->|"不允许"| Y["返回失败：page allocation failure"]
    I -->|"允许"| J["out_of_memory：计算分母并选受害者"]
    J --> K["SIGKILL 与 oom_reaper 回收地址空间"]
    K --> D

    classDef app fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef step fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef bad fill:#ff5555,stroke:#ff5555,color:#f8f8f2
    class A,Z app
    class B,C,D,E,F,G,H,I,J,K step
    class Y bad
```

如图 1 所示，一次页面分配在快速路径上失败之后，会依次经历后台回收、直接回收与内存紧缩，每一级失败才下沉一级，OOM 只是最后一级台阶；关于 LRU 扫描、脏页回写与直接回收的完整过程，我在 [[Linux/内存管理/04 内存回收：kswapd、LRU与直接回收的博弈|内存回收]] 那一篇里已经展开过。

把这段降级过程写进源码，它的主干落在 `mm/page_alloc.c` 的 `__alloc_pages_slowpath()` 里，省掉重试次数、水位判断与锁之后，剩下的结构其实很直白。

```c
/* mm/page_alloc.c，大幅简化示意，仅保留分配失败后的主干 */
page = get_page_from_freelist(gfp_mask, order, ac);   /* 快速路径 */
if (page)
    return page;

if (gfp_mask & __GFP_KSWAPD_RECLAIM)
    wake_all_kswapds(order, ac);                       /* 先叫后台回收 */

for (;;) {
    page = __alloc_pages_direct_reclaim(...);          /* 直接回收 */
    if (page)
        return page;
    page = __alloc_pages_direct_compact(...);          /* 高阶分配尝试紧缩 */
    if (page)
        return page;
    if (out_of_memory(&oc))                            /* 最后一步：判决 */
        continue;
    if (!(gfp_mask & __GFP_NOFAIL))
        return NULL;
}
```

上面这段代码里有两个关键点：`__alloc_pages_direct_compact()` 只对高阶分配有意义，普通单页分配不会靠紧缩救命；`out_of_memory()` 返回真时循环会继续重试，因为杀进程只是腾出内存的手段，分配本身还要再试一次才能知道是否成功。

**OOM Killer 不是守护进程，它是分配路径在回收彻底失败后执行的最后一段代码。**

需要注意的是，并不是所有分配失败都会走到 `out_of_memory()`，`gfp_mask` 与分配上下文会提前把一些请求拦在门外，理解这些门槛才能解释为什么同一个系统里有些失败只留下 `page allocation failure`，有些却直接杀进程。

第一道门槛是回收标志，`__GFP_DIRECT_RECLAIM` 没置位的分配不会进入直接回收，更不会进入 OOM，这类请求宁可立刻失败，典型的是中断上下文里的一些分配与驱动里的小块临时分配；`__GFP_NORETRY` 与 `__GFP_RETRY_MAYFAIL` 也表达了类似态度，前者不重试，后者允许有限重试但不希望付出杀进程的代价。

第二道门槛是文件系统标志，不带 `__GFP_FS` 的分配发生在文件系统内部路径上，此时杀掉进程也无法推进回收，内核干脆不尝试 OOM，这一点对 memcg 路径略有不同，memcg 的内存回收可以在没有 `__GFP_FS` 的情况下进行，但全局 OOM 会直接返回失败。

第三道门槛是分配阶数与代价，高阶连续页分配的失败常常不是内存总量不够，而是碎片让大块连续页凑不出来，内核把高于 `PAGE_ALLOC_COSTLY_ORDER`（值为 3）的分配视为昂贵分配，在没有 `__GFP_NOFAIL` 或 `__GFP_RETRY_MAYFAIL` 时允许直接失败，日志里留下的是 `page allocation failure` 而不是 `Out of memory`。

第四道门槛是系统状态，内核在挂起、内存热插拔等流程里会临时把 OOM killer 摘掉，此时 `out_of_memory()` 直接返回失败；如果当前进程正在退出（`PF_EXITING`），或者当前进程本身不可杀，它也不会触发一轮以自己为候选的判决。

还有一条容易被忽略的路径是 `oom_notify_list`，在真正的全局 OOM 之前，内核算会先遍历这条阻塞通知链，给那些「被通知就能释放大量缓存」的子系统最后一次机会，只要某个子系统释放了内存，这一轮就不会杀进程；memcg OOM 不走这条链，因为它的回收范围已经限定在 cgroup 内部。

用户态最常见的一次 OOM 来自缺页异常，进程访问自己已经 `mmap` 过的地址，页表里还没有对应物理页，缺页处理调用 `handle_mm_fault()`，再进入 `__alloc_pages()`，它使用的 `GFP_HIGHUSER_MOVABLE` 既允许直接回收也允许 OOM，所以「虚拟地址明明分配成功了，访问时却被杀」是常态，虚拟内存的承诺只保证地址可用，不保证页一定拿得到。

理解了判决从哪一刻开始，我们就要进入本文的核心问题：当候选集确定之后，内核究竟用什么算式挑出那个名字。

## 一份算式：oom_badness 如何计算生死名次

内核给每个候选进程算一个整数分数，比较结果放在 `oom_control` 的 `chosen_points` 里，遍历结束后取分值最大的那个；这个分数在内核里的原始单位是页，而不是百分比，代码先算出进程占用的页数，再加入由 `oom_score_adj` 换算出来的页数，最后拿页数直接比较。

把这段逻辑写成人们熟悉的等价形式，就是下面这个式子：`内部得分 = 1000 × (进程占用的页数 ÷ 分母页数) + oom_score_adj`，分子是进程实际占用的页数，分母是本次 OOM 所面对的「总内存」，乘 1000 是为了把比例换成便于阅读的千分制，偏置直接加在比例分上。

```c
/* mm/oom_kill.c，kernel 6.6，节选：oom_badness() */
long oom_badness(struct task_struct *p, unsigned long totalpages)
{
    long points;
    long adj;

    if (oom_unkillable_task(p))
        return LONG_MIN;

    p = find_lock_task_mm(p);
    if (!p)
        return LONG_MIN;

    adj = (long)p->signal->oom_score_adj;
    if (adj == OOM_SCORE_ADJ_MIN ||
            test_bit(MMF_OOM_SKIP, &p->mm->flags) ||
            in_vfork(p)) {
        task_unlock(p);
        return LONG_MIN;     /* 不是分很低，而是根本不参与比较 */
    }

    /* 分子：RSS + swap 中的页 + 页表页 */
    points = get_mm_rss(p->mm) + get_mm_counter(p->mm, MM_SWAPENTS) +
        mm_pgtables_bytes(p->mm) / PAGE_SIZE;
    task_unlock(p);

    /* 把偏置换算成页数，归一化到同一个量纲 */
    adj *= totalpages / 1000;
    points += adj;

    return points;
}
```

这段代码里有三处值得停下来看：第一，`LONG_MIN` 是「不参与比较」的哨兵值，`oom_evaluate_task()` 见到它就直接跳过，因此 `-1000` 的进程从头到尾没有算过分；第二，分子的三项分别是驻留集、swap 中的页与页表页，它们都以页为单位；第三，偏置不是乘在比例上，而是先换算成页数再加进去，数学上完全等价于加法。

分子里的三项各有各的道理，也各有各的偏差，把它们拆开看，你才能理解为什么同一个进程在不同视角下会显得「很能吃」或者「没那么能吃」。

`get_mm_rss()` 返回的驻留集等于匿名页、文件页与共享内存页之和，其中匿名页来自堆与栈，没有磁盘后端，回收时不能直接丢弃；文件页来自映射的文件，干净页其实可以直接扔掉；共享内存页主要是 tmpfs 与 System V 共享内存的页，它们同样没有可直接回写的磁盘后端。

把共享内存页计入分子是合理的，因为 tmpfs 页确实占着物理内存且无法换出到普通文件后端，但它带来一个记账偏差：同一块 tmpfs 页被三个进程映射时，三个进程的 RSS 都会加上它，分子被重复计了三次，而回收时这块内存只会被释放一次，数据库共享缓冲区与用 `/dev/shm` 做进程间队列的服务都可能因此被算成「大胃王」。

`MM_SWAPENTS` 记录的是已经被换出到 swap 的匿名页，把它们计入分子的理由很直接：换出去不等于不再占用资源，它占着 swap 空间，而 swap 空间在全局 OOM 里也是分母的一部分；这一项在 swap 用得多的机器上不可忽略，一个匿名页几乎全被换出的进程 RSS 很小，swapents 却可以很大，照样会被算成内存大户。

`mm_pgtables_bytes()` 返回页表占用的字节数，除以 `PAGE_SIZE` 后折算成页数，页表本身也是物理内存，一个使用大量分散匿名映射的进程，页表开销可以到几十 MiB，把页表计入分子意味着「靠大量小映射堆出来的虚拟占用」无法在账面上隐身。

反过来，虚拟内存大小 `total_vm`（也就是 `ps` 里的 VSZ）完全不在公式里，JVM 预留了 24 GiB 虚拟堆却只触碰了 18 GiB 时，账上只算 18 GiB；`mmap` 一块 `MAP_NORESERVE` 的大区域而从未写入，成本接近零，以 VSZ 排嫌疑犯是事后分析里最常见的错误之一。

比分子更影响结果的是分母，因为分母决定了比例分的量级，而分母并不是一个固定值，它由本次 OOM 的约束类型决定，全局 OOM 与 cgroup OOM 用的完全是两把尺子。

```c
/* mm/oom_kill.c，kernel 6.6，节选：constrained_alloc() */
if (is_memcg_oom(oc)) {
    oc->totalpages = mem_cgroup_get_max(oc->memcg) ?: 1;
    return CONSTRAINT_MEMCG;
}

/* 默认：整机可分配资源 */
oc->totalpages = totalram_pages() + total_swap_pages;
return CONSTRAINT_NONE;
```

上面这段代码展示了最常用的两种分母：全局 OOM 时 `totalpages` 等于物理内存加全部 swap，memcg OOM 时 `totalpages` 等于该 cgroup 的内存上限，`mem_cgroup_get_max()` 在 `memory.swappiness` 不为 0 时还会把 `memory.swap.max` 计入，并且不超过整机可用的 swap 额度；如果 cgroup 的 `memory.max` 写成字符串 `max`，拿到的上限是一个极大的哨兵值，比例分会被压到接近零。

分母切换带来的后果可以用一组数字过一遍：一个占用 2 GiB 匿名页的进程，在 72 GiB 的全局分母下只拿到约 2.8% 的比例分，也就是 28 分；如果它跑在 `memory.max=8Gi` 的容器里并触发 memcg OOM，同样的 2 GiB 变成 25% 的比例分，也就是 250 分，名次因此可能翻转。

**oom_badness 比的是内存页数，不是百分比；分母一旦换掉，同一个进程的名次就会变。**

理解了分子与分母，我们再来看看 `oom_score_adj` 这个被误读最多的旋钮，内核文档对它的描述没有含糊之处：取值从 -1000 到 +1000，会被加到 badness 分数上，用来把偏好极化到「永远优先杀它」与「完全不参与候选」两端。

**oom_score_adj 是加法偏置，不是权重，它改变的是账面上的占用而不是进程的重要性。**

既然一分偏置等于分母的千分之一，它就可以换算成绝对内存量，在 64 GiB 加 8 GiB swap 的节点上，一分约等于 73.7 MiB，-500 买到的额度约 36 GiB；在一台 `memory.max=512Mi` 的边车容器里，一分约等于 524 KiB，-500 只换来约 256 MiB，同一份配置在整机与容器里的含义差了两个数量级。

加法与乘法的差别可以用一组能算出差异的数字说明：在 72 GiB 分母下，进程 A 占 10%、偏置为 0，内部分数是 100；进程 B 占 60%、偏置为 -500，内部分数是 600 减 500 也等于 100，两者平局，胜负交给遍历顺序；如果按「权重减半」的乘法理解，B 的分数会是 300，远高于 A，结论就反过来了。

**-1000 不是把分数压到最低，而是让这个任务根本不进入候选集。**

`oom_badness()` 在读到 `adj == OOM_SCORE_ADJ_MIN` 时直接返回 `LONG_MIN`，`oom_evaluate_task()` 见到 `LONG_MIN` 就跳过，`/proc/<pid>/oom_score` 见到 `LONG_MIN` 就打印 0，三个函数在同一条规则上保持一致，只是表现不同。

写这个值需要权限门槛，`__set_oom_adj()` 只检查一件事：新值是否低于该进程记录的 `oom_score_adj_min`，低于则要求调用方具备 `CAP_SYS_RESOURCE`；这个下限由上一次带该能力的写入决定，所以普通进程可以给自己「提分」让自己更容易被杀，也可以把分数调回自己的下限，但无法把下限再往下推，容器里的 root 能否写 -1000 取决于容器是否被授予该能力。

还有一个常被引用的说法需要纠正：PID 1 之所以杀不掉，不是因为它被设了 -1000，而是因为 `oom_unkillable_task()` 里的 `is_global_init()` 直接把它排除了，与偏置无关；内核线程同理，靠的是 `PF_KTHREAD` 与没有用户地址空间，而即便你给某个普通进程写了 -1000，那也只是把它从这次 OOM 的候选集里删掉，它的页缓存该回收还是会被回收，`-1000` 从不影响回收决策。

`oom_score_adj` 存在 `signal_struct` 上，属于线程组级别，`fork` 与 `exec` 都会保留，所以设置位置有讲究：必须在目标进程 `exec` 之前设置，服务自己启动时写 `/proc/self/oom_score_adj` 是有效的，因为随后的 `exec` 会保留这个值；如果 shell 脚本设置了它再 `fork` 出一堆子进程，子进程会全部继承，包括那些根本不需要保护的辅助进程。

生产上有三个设置渠道，越靠近进程启动的那一个越有最终决定权：systemd 单元用 `OOMScoreAdjust=` 在 `exec` 之前写入，重启后仍然生效；容器运行时按编排层给出的值写入，Kubernetes 的路径是 kubelet 计算、通过 OCI 运行时配置传给 runc，再由容器 init 进程与它的后代继承；裸进程则在初始化阶段自己写 `/proc/self/oom_score_adj`。

```bash
# 查看与临时调整（重启失效）
$ cat /proc/$(pgrep -x mysqld)/oom_score_adj
0
# echo -800 > /proc/$(pgrep -x mysqld)/oom_score_adj

# systemd：持久生效，且写在 exec 之前
# systemctl edit mysqld.service
# [Service]
# OOMScoreAdjust=-800

# 容器里看到的是容器 init 进程的偏置
$ kubectl exec java-0 -- cat /proc/1/oom_score_adj
-997
```

上面这些命令把「当前值」「持久配置」与「容器内视图」放在了一起，容器里读 `/proc/1/oom_score_adj` 看到的是 kubelet 根据 QoS 写入并由 init 进程继承的值，而不是宿主机上某个进程的偏置。

最常见的误读是 `/proc/<pid>/oom_score`，它读起来像是「这个进程的危险程度，0 到 1000」，实际导出的是经过平移与缩放后的值，`fs/proc/base.c` 里的 `proc_oom_score()` 用的公式如下。

```c
/* fs/proc/base.c，kernel 6.6，节选：proc_oom_score() */
unsigned long totalpages = totalram_pages() + total_swap_pages;
unsigned long points = 0;
long badness = oom_badness(task, totalpages);

if (badness != LONG_MIN)
    points = (1000 + badness * 1000 / (long)totalpages) * 2 / 3;
seq_printf(m, "%lu\n", points);
```

把数字代进去就能读懂这个读数：一个几乎不占内存、偏置为 0 的进程，内部得分约为 0，读数是 666；一个吃了半台机器内存、偏置为 0 的进程，读数是 1000；一个偏置为 +1000 且几乎不占内存的进程，读数是 1333；偏置为 -1000 的进程因为 `LONG_MIN` 被打印成 0，而内部分数为负的进程读数落在 0 到 666 之间，看起来仍在「中游」。

这张读数里还有一个容器场景的关键陷阱：`proc_oom_score()` 的分母永远是整机的 `totalram_pages() + total_swap_pages`，而不是某个 cgroup 的 `memory.max`，所以你在容器里看到 `/proc/1/oom_score` 只有几十或一百多，并不代表它在 memcg OOM 里排得靠后，当分母缩到 2 GiB 时它可能就是容器里分最高、最先被选中的那个进程。

候选遍历本身很朴素，但有两处实现细节会改变结果：一处是平局处理，循环只有在 `points < oc->chosen_points` 时才跳过，等号会进入选择分支，进程表按链表顺序遍历，于是分数相同时靠后的进程胜出；这个规则没有文档化，也不该被依赖，但它确实能解释「两个几乎同分的进程为什么死的是 B」。

另一处是已有受害者时的中止，如果遍历中发现某个任务已经是 OOM victim 且尚未被 `MMF_OOM_SKIP` 标记，循环会直接中止，本次不再另选他人，内核有意避免同一轮 OOM 连杀多人，把希望押在第一个受害者尽快退出上。

```c
/* mm/oom_kill.c，kernel 6.6，节选：oom_evaluate_task() */
if (!is_sysrq_oom(oc) && tsk_is_oom_victim(task)) {
    if (test_bit(MMF_OOM_SKIP, &task->signal->oom_mm->flags))
        goto next;
    goto abort;          /* 已经有人在死，别再添一个 */
}

points = oom_badness(task, oc->totalpages);
if (points == LONG_MIN || points < oc->chosen_points)
    goto next;           /* 相等时进入下面的 select，后遍历者胜出 */
```

上面这段代码把「平局偏向后者」与「已有受害者时中止」两条规则放在了一起，它们解释了很多复盘中「为什么不是内存最大的那个先死」的疑问：有时是偏置改变了分数，有时是遍历在遇到已有受害者时提前停住了。

理解了算式的每一部分，我们就可以把视野从「一个进程」拉到「一个范围」，看看全局 OOM 与 cgroup OOM 在入口、候选集与收尾上到底差在哪里。

## 两套范围：全局 OOM 与 cgroup OOM

全局 OOM 的入口是 `out_of_memory()`，这条决策链的顺序是固定的：先看 OOM killer 是否被临时摘掉，再看当前进程是否已经在退出、`gfp_mask` 是否缺少 `__GFP_FS`，接着给 `oom_notify_list` 上的子系统最后一次主动释放内存的机会，然后确定约束类型与分母，检查 `panic_on_oom`，最后进入 `select_bad_process()` 选人。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["out_of_memory(oc)"] --> B{"OOM killer 被临时摘掉？"}
    B -->|"是"| R1["返回 false，分配失败"]
    B -->|"否"| C{"当前进程可杀且 oom_kill_allocating_task 开启？"}
    C -->|"是"| K1["直接选当前进程"]
    C -->|"否"| D{"是否 memcg OOM？"}
    D -->|"否"| E["调用 oom_notify_list，最后一次释放内存"]
    E --> F{"有子系统释放了内存？"}
    F -->|"是"| R2["返回 true，本轮不杀"]
    F -->|"否"| G["constrained_alloc()：确定约束与分母"]
    D -->|"是"| G
    G --> H["check_panic_on_oom()"]
    H --> I{"命中 panic_on_oom？"}
    I -->|"是"| P1["panic"]
    I -->|"否"| J["select_bad_process() 或 mem_cgroup_scan_tasks()"]
    J --> K{"选到受害者？"}
    K -->|"否"| L{"全局 OOM？"}
    L -->|"是"| P2["panic：System is deadlocked on memory"]
    L -->|"否"| R3["返回 false，本次分配失败"]
    K -->|"是"| M["oom_kill_process()：SIGKILL + oom_reaper"]
    K1 --> M

    classDef start fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef step fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef bad fill:#ff5555,stroke:#ff5555,color:#f8f8f2
    class A start
    class B,C,D,E,F,G,H,I,J,K,L,M,K1 step
    class R1,R2,R3,P1,P2 bad
```

如图 2 所示，`out_of_memory()` 不是一上来就选人，它要先排除「不该杀」「杀了也没用」「还有别的办法」三类情况，再决定是让当前进程去死还是遍历候选集；全局 OOM 找不到人时只能 `panic`，因为分配器已经没有任何退路，返回失败会让调用者在「必须拿到页」的语义下原地打转。

在进入 `oom_badness()` 之前，`oom_evaluate_task()` 会先过几道筛子，每一道都能让一个进程免于比较：PID 1 由 `is_global_init()` 排除，内核线程由 `PF_KTHREAD` 排除，没有 `mm` 的任务被排除，不在 cpuset 允许节点上的进程、正在进行 `vfork` 的进程、已经处于 OOM 流程中的受害者都会按不同理由跳过。

cpuset 与 mempolicy 造成的 OOM 属于另外两种约束，前者把分母缩到 cpuset 允许的内存节点，后者按 mempolicy 指定的节点计算，日志里分别以 `constraint=CONSTRAINT_CPUSET` 与 `constraint=CONSTRAINT_MEMORY_POLICY` 出现；它们提醒我们，「总量」这个词在 NUMA 机器上并不是只有一个值。

`vm.oom_kill_allocating_task` 是现场常被讨论的一个开关，打开后如果当前正在分配的进程本身可杀且满足 cpuset 约束，内核会跳过遍历直接选它，好处是省掉扫描所有进程的开销、也不会误伤无关进程；坏处是「谁碰巧触发了缺页就杀谁」，一个只占几个页的分配者也可能因为某个邻居吃光内存而替死，所以它通常只在明确希望「谁失败谁承担」的场景里使用。

选定受害者之后，`oom_kill_process()` 做的事情比「发一个 SIGKILL」多得多：它先调用 `do_send_sig_info(SIGKILL, SEND_SIG_PRIV, victim, PIDTYPE_TGID)` 把信号发给整个线程组，再调用 `mark_oom_victim()` 给受害者打上 `TIF_MEMDIE` 标记，并让它获得一份内存保留额度，保证它在退出过程中申请内存不再被卡住。

`TIF_MEMDIE` 只解决「能退出」，不解决「退出得慢」，用户态进程可能在不可中断睡眠里等 IO，也可能在拿锁时卡住，等它自己释放内存会把整机拖进长时间的无进展状态，为此内核从 4.7 起引入 `oom_reaper`，被判死的进程会被排进收割队列，由一个内核线程异步遍历并释放它的匿名页。

```text
[58291.413210] Out of memory: Killed process 28672 (java) total-vm:25165824kB, anon-rss:18874368kB, file-rss:1048576kB, shmem-rss:0kB, UID:1000 pgtables:49152kB oom_score_adj:0
[58291.413890] oom_reaper: reaped process 28672 (java), now anon-rss:18432kB, file-rss:1048576kB, shmem-rss:0kB
```

上面两行分别对应「判死」与「收割」：行刑行里的 `anon-rss`、`file-rss`、`shmem-rss` 说明死者的内存构成，`pgtables` 是页表开销，`total-vm` 只作参考；`oom_reaper` 那一行说明匿名页已经被异步释放到只剩很小一部分，如果地址空间因为被 `get_user_pages` 一类引用而无法安全收割，日志会留下 `oom_reaper: unable to reap pid:...`，这时才真的只能等它自己退出。

`vm.panic_on_oom` 是现场最容易被配错的一个开关，因为它的文档语义与直觉相反：取 0 时正常挑受害者，取 2 时在打印日志后直接 `panic`，把选择权交给重启策略，取 1 时只对 `CONSTRAINT_NONE` 生效，也就是只有整机内存耗尽这种 OOM 才会 `panic`。

```c
/* mm/oom_kill.c，kernel 6.6，节选：check_panic_on_oom() */
if (likely(!sysctl_panic_on_oom))
    return;
if (sysctl_panic_on_oom != 2) {
    /* 值为 1 时只影响 CONSTRAINT_NONE */
    if (oc->constraint != CONSTRAINT_NONE)
        return;
}
if (is_sysrq_oom(oc))     /* 手工触发的演练不 panic */
    return;
dump_header(oc, NULL);
panic("Out of memory: %s panic_on_oom is enabled\n",
      sysctl_panic_on_oom == 2 ? "compulsory" : "system-wide");
```

上面这段代码直接推翻了一个流传很广的配法：在容器宿主机上设 `panic_on_oom=1`，指望「容器内存超限就把节点重启」，真实行为是容器 OOM 走 `CONSTRAINT_MEMCG`，内核既不 `panic` 也不重启节点，只会继续杀进程；只有当整机内存被吃穿时才 `panic`，想强制任何 OOM 都重启节点只能配 2，而 2 的代价是任何一个容器的限额越界都能把整台机器带走。

**panic_on_oom=1 只对整机 OOM 生效，容器越限不会因此重启节点。**

全局 OOM 找不到可杀进程时内核只能 `panic("System is deadlocked on memory")`，因为此时所有进程都被排除，分配器无法通过等待或重试获得进展；memcg OOM 找不到人时不会 `panic`，`out_of_memory()` 返回 false，`try_charge()` 返回 `-ENOMEM`，缺页处理以 `VM_FAULT_OOM` 收场，在较新的内核上会看到缺页反复重试的日志。

把全局与 cgroup 两个入口放在一起对照，差异集中在分母、候选集与无人可杀时的收尾上，下面的表把这几项列清楚。

| 维度 | 全局 OOM | memcg OOM |
| :--- | :--- | :--- |
| 入口 | 分配器慢速路径 → `out_of_memory()` | `try_charge()` → `mem_cgroup_out_of_memory()` |
| 分母 | 物理内存 + 全部 swap | `memory.max`，视 swappiness 加 `swap.max` |
| 候选集 | 全机进程 | 该 cgroup 及其后代内进程 |
| 触发条件 | 整机回收失败 | 本 cgroup 超限且回收失败 |
| 日志前缀 | `Out of memory:` | `Memory cgroup out of memory:` |
| 约束字段 | `constraint=CONSTRAINT_NONE` | `constraint=CONSTRAINT_MEMCG` |
| 无人生还时 | `panic` | 返回 false，分配失败 |
| 宿主内存占用 | 必须真的紧张 | 可以很空闲 |

这张表还回答了「容器 OOM 被杀，宿主的告警为什么没响」：两者的触发条件根本不同，一个看整机水位，一个看账本余额，把它当成同一件事来监控，必然漏报。

cgroup v2 与 v1 在「能不能不杀」这一点上分道扬镳，v1 提供 `memory.oom_control`，把 `oom_kill_disable` 写成 1 之后，memcg 超限不再触发 OOM killer，而是让缺页的进程在缺页处理结束时睡在 memcg 的等待队列上，等待外部把内存腾出来。

这条等待没有超时，只要没人释放内存，进程就会一直停在缺页路径上，既不返回也不退出，虽然致命信号仍然能把它唤醒，但它当时若握着锁，整个服务就跟着无响应；配合 `cgroup.event_control` 的 eventfd，用户态程序还能收到 `under_oom` 通知，Docker 的 `--oom-kill-disable` 走的就是这条路径。

cgroup v2 删掉了这个开关，新体系里「不想被杀」只能靠两件事：用 `memory.high` 做软上限，超限时只触发回收与节流，不做 kill；或者引入用户态的监管者作为外部 OOM 处理者，systemd-oomd 就是按 cgroup 的 PSI 压力指标在内存真正打满之前杀掉整个 unit 或 cgroup，它属于用户态 OOM，日志落在 journald 而不是 `dmesg` 里。

关于 cgroup 的记账、层级与 `memory.stat` 细节，我在 [[Linux/内存管理/08 CGroups 内存子系统：容器内存隔离的底层实现|cgroup 内存子系统]] 那一篇里已经展开，这里只保留与判死相关的部分；接下来我们把镜头切进容器，看看一个普通的 Pod 是怎么一步步走到 `OOMKilled` 的。

## 容器现场：memory.max、memory.high 与退出码 137

容器场景的 OOM 与整机场景共享同一套选人算法，分叉发生在更前面的一步：内存记账，cgroup v2 里一次匿名页分配在拿到页之后要调用 `try_charge()` 把页记到所属 memcg 的账上，账面超过 `memory.max` 时，内核先在该 cgroup 范围内强制回收，回收后仍然超限，才调用 `mem_cgroup_out_of_memory()`。

这条路径有一个容易被忽略的性质：它从不会因为「宿主还有空闲内存」而放弃，记账是按 cgroup 记的，限额是相对这个 cgroup 的局部边界，哪怕整机还剩 40 GiB 空闲，一个 `memory.max=2Gi` 的容器把 2 GiB 吃满之后一样会触发 memcg OOM。

反过来说，这也是容器里「被杀」与「节点内存告警」经常对不上的原因：节点指标度量的是整机可用内存，容器指标度量的是本 cgroup 的账本余额，两个数字回答的是两个问题，一个容器可以在整机很空闲的时候反复被杀。

**容器 OOM 的触发条件是账本越过限额，而不是宿主机还剩多少内存。**

理解了这一点，再看 `memory.max` 与 `memory.high` 的分工就清楚了：`memory.max` 是硬上限，越限且回收失败就进入 memcg OOM；`memory.high` 是软上限，越限时内核会节流分配并触发回收，但不会杀进程，同时把 `memory.events` 里的 `high` 计数加一。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["容器内进程触发缺页或分配"] --> B["try_charge()：把页记到 memcg 账上"]
    B --> C{"账面超过 memory.high？"}
    C -->|"是"| D["节流并回收本 cgroup 页，high 计数加一"]
    C -->|"否"| E{"账面超过 memory.max？"}
    D --> E
    E -->|"否"| Z["分配成功"]
    E -->|"是"| F["cgroup 内强制回收"]
    F --> G{"回收后仍在限额之上？"}
    G -->|"否"| Z
    G -->|"是"| H["mem_cgroup_out_of_memory()"]
    H --> I["分母 = memory.max（视 swappiness 加 swap.max）"]
    I --> J["mem_cgroup_scan_tasks()：只在本 cgroup 内选人"]
    J --> K["SIGKILL，容器内进程死亡"]
    K --> L["memory.events 的 oom 与 oom_kill 累加"]

    classDef app fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef step fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef bad fill:#ff5555,stroke:#ff5555,color:#f8f8f2
    class A,Z app
    class B,C,D,E,F,G,H,I,J step
    class K,L bad
```

如图 3 所示，`memory.high` 与 `memory.max` 是同一条记账路径上的两道门，前者负责让容器在撞线之前先慢下来，后者才负责在撞线之后做取舍；Kubernetes 主要通过 `limits.memory` 设置 `memory.max`，`memory.high` 通常由独立的 cgroup 配置或 systemd 资源控制设置，二者不是同一个参数。

**memory.high 让容器在撞线之前先慢下来，memory.max 才在撞线之后做取舍。**

cgroup 事件的观测入口是 `memory.events` 与 `memory.events.local`，前者包含后代 cgroup 的累计计数，后者只统计本层，在一个 Pod 级 cgroup 上读 `memory.events` 看到的是它所有容器之和，在容器级 cgroup 上读才是这个容器自己的账。

```bash
$ cat /sys/fs/cgroup/kubepods.slice/kubepods-burstable.slice/kubepods-burstable-pod8f1c.slice/cri-containerd-3a9e.scope/memory.events
low 0
high 12
max 3
oom 2
oom_kill 2
oom_group_kill 0

$ cat /sys/fs/cgroup/kubepods.slice/kubepods-burstable.slice/kubepods-burstable-pod8f1c.slice/cri-containerd-3a9e.scope/memory.events.local
low 0
high 12
max 3
oom 2
oom_kill 2
oom_group_kill 0
```

上面这段输出里，`high` 表示触发软上限的次数，`max` 表示撞到硬上限的次数，`oom` 表示进入 memcg OOM 判决的次数，`oom_kill` 表示实际杀掉进程的次数；在单层 cgroup 上两个文件的值相同，在多级层级上它们的差值正好反映子 cgroup 的活动。

读这些计数时要知道它们都是累计值，容器重启后如果 cgroup 没有被销毁（Pod 还在、只是容器重建），计数会继续累加，适合判断「是不是反复被杀」；容器级 cgroup 会随容器退出而消失，所以要在重启之前抓取，或者依赖 kubelet 与监控系统的采样。

`memory.max` 还有一条边界：写成字符串 `max` 表示不限制，此时 `mem_cgroup_get_max()` 返回一个极大的哨兵值，比例分被压到接近零，排序几乎完全由偏置决定；正常情况下没有限额就不会越限，但如果因为层级继承或 swap 记账把进程放进了错误的 cgroup，就可能出现「分母形同虚设、偏置一人决定生死」的怪现象。

`memory.oom.group` 解决的是多进程容器的协作问题，默认行为是「杀一个」，在单进程容器里没问题，在多进程协作的容器里可能更糟：主进程被杀，留下的工作进程还在写半成品，重启后要做一次艰难的状态修复；把 `memory.oom.group` 设为 1 之后，内核在杀掉受害者的同时会把这个 cgroup 里的所有任务一起杀掉。

实现上有一个容易误判的细节：真正被整组杀掉的 cgroup 不一定是受害者所在的那一层，`mem_cgroup_get_oom_group()` 从受害者的 cgroup 向上走到本次 OOM 的域，记录沿途最后一个设了 `oom_group=1` 的 cgroup，也就是最高一层的那个，随后对整个组调用 `mem_cgroup_scan_tasks(..., oom_kill_memcg_member, ...)`，日志里会出现 `Tasks in ... are going to be killed due to memory.oom.group set`，`memory.events` 的 `oom_group_kill` 也会累加。

```bash
# 在 Pod 级 cgroup 上设置整组退出，避免留下半成品
# echo 1 > /sys/fs/cgroup/kubepods.slice/.../memory.oom.group

# 事后从事件里确认确实发生了组杀
$ grep oom_group_kill /sys/fs/cgroup/kubepods.slice/.../memory.events
oom_group_kill 1
```

上面这两步分别对应「配置」与「取证」，`oom_group_kill` 计数不为零说明这次 OOM 不是只杀了一个进程，而是按 `oom.group` 把整组任务一起结束了；这个开关在 cgroup v1 下不存在，`mem_cgroup_get_oom_group()` 在非 v2 上直接返回 NULL，迁移到 v2 之后才真正可用。

Kubernetes 这一侧，kubelet 会根据 Pod 的 QoS 类别给容器算一个 `oom_score_adj`，算法写在 `pkg/kubelet/qos/policy.go` 里：Guaranteed 与节点关键 Pod 取 -997，BestEffort 取 1000，Burstable 取 `1000 - 1000 × requests.memory / nodeCapacity`，并把下限压在 3，把恰好等于 1000 的值减一以避免与 BestEffort 同分，kubelet 自身与 kube-proxy 取 -999。

这里有两个必须纠正的常见理解：第一，Burstable 的公式用的是 `requests` 而不是 `limits`，语义是「申请得越少，在节点级 OOM 里越先死」，与「限额设得越小越容易被杀」不是一回事；第二，这套偏置只影响节点级全局 OOM 的排序，容器自己越过 `memory.max` 触发的 memcg OOM 只在这个容器内选人，Guaranteed 的 -997 完全帮不上忙，这就是为什么一个 `requests=limits` 的 Guaranteed Pod 照样会 `OOMKilled`。

更准确地说，-997 在节点级全局 OOM 里把它排到最后，但在容器越限触发的 memcg OOM 里，候选集只有这个容器里的进程，如果容器只有主进程，偏置再低也没有第二个候选替它去死；即便容器里有多个进程，-997 也只改变容器内的排序，不会把死亡转移到容器之外。

容器死亡之后留下的证据分散在三个地方：内核日志在宿主机的 `dmesg` 或 `journalctl -k` 里，cgroup 事件在宿主机的 `/sys/fs/cgroup/` 下，Kubernetes 侧的退出原因写在 Pod 的 `containerStatuses` 里，三者的时间点与字段各不相同。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant App as 容器内进程
    participant K as 内核 memcg
    participant C as 容器运行时
    participant KB as kubelet
    participant API as Kubernetes API
    App->>K: 缺页或 malloc，需要新的物理页
    K->>K: try_charge 检查 memory.max
    K->>K: cgroup 内回收失败，进入 memcg OOM
    K->>App: SIGKILL（日志落在宿主 dmesg）
    K-->>K: oom_reaper 收割匿名页
    K-->>C: 容器退出，状态码 137
    C-->>KB: CRI 退出事件，reason=OOMKilled
    KB->>API: 写入 lastState 与事件
    KB-->>KB: 按 restartPolicy 决定是否重启
```

如图 4 所示，从分配失败到 `OOMKilled` 是一条跨内核、运行时与 kubelet 的链路：真正执行 `SIGKILL` 的是内核，容器运行时看到退出状态并识别 cgroup OOM 事件，kubelet 只是记录者与重启者，把责任归给 kubelet 会导致排查方向整条跑偏。

`exitCode=137` 需要单独澄清，它等于 128 加 9，含义是「被 SIGKILL 终止」，而 SIGKILL 的发起者可能是内核 OOM killer、可能是 `docker stop` 在宽限期后补的那一刀、也可能是任何有权限的进程，区分依据是 `reason` 字段。

容器运行时在检测到 cgroup 的 OOM 事件时会把 `reason` 填成 `OOMKilled`，仅仅是被超时强杀或手工 `kill -9` 时，`reason` 会是 `Error`、`Completed` 之类或者为空，而 `exitCode` 依旧是 137；所以只看退出码会把「被 OOM 杀」和「被正常终止流程强杀」混在一起。

```bash
# 先看 reason，再看宿主侧的 cgroup 与内核日志
$ kubectl get pod java-0 -o jsonpath='{.status.containerStatuses[0].lastState.terminated}'
{"exitCode":137,"reason":"OOMKilled","startedAt":"...","finishedAt":"..."}

# 宿主侧核对本次 OOM 的 cgroup 路径与 Pod UID 是否吻合
$ dmesg -T | grep -E 'oom_memcg=.*pod8f1c' | tail -3

# 整机累计次数
$ grep -w oom_kill /proc/vmstat
oom_kill 17
```

上面这三条命令分别回答「Kubernetes 认为它怎么死的」「宿主内核当时杀的是哪个 cgroup」「这台机器历史上总共发生过多少次 OOM kill」，其中 `/proc/vmstat` 的 `oom_kill` 只有总数没有主语，容器内读到的也是全机值，不能拿它定位具体容器。

**exit code 137 只说明进程死于 SIGKILL，OOMKilled 才说明这一刀来自内核的内存判决。**

还需要区分三种「因内存而死」：内核 OOM 是最后一层，进程被 SIGKILL，日志在 `dmesg`；kubelet 驱逐是用户态决策，节点 `memory.available` 触发阈值，Pod 被标记 `Evicted` 并删除，日志在事件与 kubelet 日志里；systemd-oomd 一类用户态监管者按 PSI 压力提前杀 cgroup，日志在 journald，三者混为一谈就会得出「Kubernetes 杀了我的容器」这类结论。

还有一个边界是容器内的内存账本不只包含匿名页，Page Cache、tmpfs 与内核对象同样计入 `memory.current`，关于页缓存与 `Shmem` 如何记账，我在 [[Linux/文件系统与存储/03 Page Cache 与脏页回写——Linux 为什么用内存缓存磁盘|Page Cache 与脏页回写]] 那一篇里已经讲过，所以一个容器被 memcg OOM 杀死，未必是堆内存泄漏，也可能是大量文件缓存把账面顶到了 `memory.max`。

把容器现场的证据链串起来，下一步要回答的是那些更隐蔽的失败：为什么整机明明还有可用内存，分配却失败了；为什么 swap 明明没满，OOM 还是来了。

## 碎片、Swap 与那些还有可用内存的时刻

在排障现场，最常见的争辩是「内存还有 free，为什么就 OOM 了」，这句话里其实混着三个不同口径的问题：`free` 命令里的 `free` 列只是完全没有被使用的页，Linux 的设计取向是「空闲内存就是浪费」，所以它常年很小，真正用于容量判断的是 `available` 列，也就是 `MemAvailable` 估算的可分配内存。

`MemAvailable` 会把可回收的 Page Cache 与可回收 slab 折算进去，再扣掉水位保留，因此「`free` 很小但 `available` 很大」是健康状态而不是内存耗尽；反过来，容器 OOM 与宿主 `MemAvailable` 基本无关，容器 OOM 的分母是限额，宿主可能还剩几十 GiB，这是「看起来还有内存却 OOM」的第一种可能。

第二种可能是内存碎片，阶数大于 3 的连续页分配需要一块连续的物理内存，伙伴系统里的空闲页总量可能很充足，但都碎在低阶块里，凑不出请求的连续块，此时即便 `MemAvailable` 很高，大块分配依然失败。

**高阶连续页分配失败往往不是内存总量不够，而是碎片让大块页凑不出来。**

这类失败留下的日志是 `page allocation failure: order:9, mode:0x...` 而不是 `Out of memory`，它通常来自透明大页、巨型帧缓冲区、驱动 DMA 或内核里的大块连续分配，阶数大于 `PAGE_ALLOC_COSTLY_ORDER`（值为 3）的分配在没有 `__GFP_NOFAIL` 或 `__GFP_RETRY_MAYFAIL` 时允许直接返回失败，不触发 OOM。

```bash
# 区分两类失败：OOM 杀进程与高阶分配失败
$ dmesg -T | grep -E 'Out of memory|page allocation failure' | tail -10

# 查看各阶空闲块的数量，阶数越高越难凑
$ cat /proc/buddyinfo
Node 0, zone   Normal   1024  512  256  128   64   32   16   8   4   2   0
Node 0, zone  Movable    256  128   64   32    8    4    2   1   0   0   0

# 查看碎片指数与主动紧缩开关
$ sysctl vm.extfrag_threshold vm.compaction_proactiveness
vm.extfrag_threshold = 500
vm.compaction_proactiveness = 20
```

上面这段输出里，`buddyinfo` 靠右的各列代表高阶空闲块，如果高阶级数大面积为 0 而低阶级数很多，就说明内存被碎片化；`extfrag_threshold` 决定内核在多大碎片程度上认为「这次高阶分配值得紧缩」，`compaction_proactiveness` 控制后台主动紧缩的积极程度，`/proc/sys/vm/compact_memory` 可以手工触发一次全局紧缩。

碎片问题与 OOM 是两条路，加内存或调大 `min_free_kbytes` 都不一定能解决，正确的处置通常是减少高阶分配的需求、预留大页、在业务低峰期做紧缩、或者把那些必须大块连续内存的负载隔离到独立节点；关于大页与 TLB 的机制，我会在下一篇文章里展开。

第三种「看似还有内存」的情形来自 swap，swap 把匿名页换出，让 RSS 看起来变小，但被换出的页仍然计入 `oom_badness` 的分子，`MM_SWAPENTS` 会把它算回来；同时全局 OOM 的分母包含全部 swap，所以 swap 空间本身也提供了账面额度，一个 swap 用量很大的进程未必比一个 RSS 很大的进程安全。

在 cgroup 场景里，分母里的 swap 额度取决于 `memory.swappiness`：`mem_cgroup_get_max()` 只有在 swappiness 不为 0 时才把 `memory.swap.max` 加入分母，而已换出的页仍然按页计入分子，因此把 `memory.swappiness` 设为 0 的容器，如果它的进程仍有 swapents，比例分会被抬高，更容易成为首个受害者；`memory.swap.max=0` 则直接禁止换出，让匿名页压力全部留在内存里，OOM 会更早到来。

swap 本身也会成为压力源，当换出速度跟不上缺页速度时，系统会把大量时间花在换入换出上，表现为 IO 等待很高、吞吐骤降，但此时未必触发 OOM，这就是「内存没有耗尽但系统已经不可用」的抖动，它属于内存回收性能问题，而不是 OOM 判决问题。

第四种可能是 overcommit 策略带来的失败提前，`vm.overcommit_memory` 取 0 是启发式超额，`mmap` 阶段的明显不可能请求会被拒；取 1 是「永远答应」，把失败全部推后到缺页与 OOM；取 2 是严格核算，`CommitLimit` 之外直接返回 `ENOMEM`，把失败提前到分配虚拟地址的那一刻。

严格核算的场景常见于金融与支付系统，理由是「宁可让程序看到 `ENOMEM` 并降级，也不要被神秘地杀掉」，代价是必须精确规划容量，而且 `fork` 一个大进程时会因为提交量瞬间翻倍而失败；更重要的是，overcommit 只约束虚拟提交量，并不阻止内核为 page cache、内核栈、slab 与网络缓冲区分配物理页，所以即使 `Committed_AS` 没有越过 `CommitLimit`，系统仍然可能因为物理内存与 cgroup 限额触发 OOM。

```bash
$ cat /proc/meminfo | grep -E 'CommitLimit|Committed_AS'
CommitLimit:    34603008 kB
Committed_AS:   18451200 kB

$ sysctl vm.overcommit_memory vm.overcommit_ratio
vm.overcommit_memory = 0
vm.overcommit_ratio = 50
```

上面这组输出用来说明 commit 口径的边界：`CommitLimit` 只在 `overcommit_memory` 为 2 时用于判定，`Committed_AS` 是当前已提交的虚拟内存估算，它们与 `MemAvailable` 不是同一层账本；把 `overcommit_memory` 设成 2 可以避免「虚拟内存无限答应、缺页时才爆」，但不能替代 cgroup 限额与容量规划。

第五种可能是页被锁住，`mlock()` 让指定范围的页不可换出、不可回收，`mlockall(MCL_FUTURE)` 还会影响之后的所有映射，这些页在内存账上变成不可回收的硬占用，它们会让其他进程更早撞上 OOM，而它们自己并不会因此不被 OOM 选中；`mlock` 的正确用途是降低延迟抖动与避免敏感数据被换出，不是躲避 OOM。

在 cgroup 场景里，内核内存也会被记账，`memory.current` 不只包含匿名页，还包含 page cache、tmpfs、页表、slab、内核栈与 socket 缓冲区，`memory.stat` 里的 `anon`、`file`、`shmem`、`kernel`、`slab`、`sock` 等字段可以帮助你把「账到底记在谁头上」拆开看；只看进程 RSS 常常解释不了容器为什么撞线。

```bash
$ cat /sys/fs/cgroup/kubepods.slice/.../cri-containerd-3a9e.scope/memory.stat | \
    grep -E '^(anon|file|shmem|kernel|slab|sock|file_dirty|file_writeback) '
anon 6815744000
file 1184890880
shmem 33554432
kernel 41287680
slab 20971520
sock 8388608
file_dirty 1048576
file_writeback 0
```

上面这段输出把容器的内存账本拆成了匿名页、文件页、共享内存、内核内存与 socket 缓冲几块，如果 `anon` 稳定而 `file` 或 `shmem` 在涨，说明问题可能不在堆泄漏而在缓存或 tmpfs；如果 `slab`、`sock` 或页表相关字段异常，则要从内核对象与网络连接上找原因。

最后一种「还有内存」的错觉来自用户态监管者，systemd-oomd 会根据 `/proc/pressure/memory` 或 cgroup 的 `memory.pressure` 判断内存压力，在压力持续超过配置阈值时提前杀掉整个 cgroup，它的判据是 PSI 停顿时间而不是 `memory.max` 是否被越过，因此它可能在容器还没触达 `memory.max` 时就先动手，日志落在 journald 里。

```bash
$ cat /proc/pressure/memory
some avg10=1.25 avg60=0.80 avg300=0.45 total=12345678
full avg10=0.60 avg60=0.35 avg300=0.12 total=3456789
```

上面这两行里，`some` 表示至少有一个任务因为内存压力停下来的时间比例，`full` 表示所有任务都停下来的时间比例，systemd-oomd 与 Kubernetes 的 memory pressure 判断都建立在这类指标上；它和内核 OOM 是两套互补的机制，一个提前止损，一个在撞线后兜底。

把这一节的边界收拢一下：`free` 不等于可用内存，容器 OOM 不看宿主 `MemAvailable`，高阶分配失败可能是碎片而不是总量不足，swap、overcommit 与 `mlock` 都会改变「什么时候算耗尽」，而 cgroup 的账本比进程 RSS 宽得多。

理解了这些边界，我们再回到事故现场，看看如何从一段日志出发，把「谁死了、为什么是它、是谁的内存压垮了它」这三个问题按证据拆开。

## 判案与处置：从 dmesg 到配置顺序

一段完整的 OOM 日志结构是固定的，读的时候不妨按段拆：第一段是触发段，`<comm> invoked oom-killer: gfp_mask=..., order=..., oom_score_adj=...`，它告诉你谁在做这次分配、分配的阶数与标志以及发起者自己的偏置；第二段是快照段，包含当时的 `meminfo` 摘要、`Tasks state (memory values in pages):` 后面的进程表以及 `oom-kill:constraint=...` 这一行。

第三段是行刑段，`Out of memory: Killed process ...` 或 `Memory cgroup out of memory: Killed process ...`，后面跟着 `total-vm`、`anon-rss`、`file-rss`、`shmem-rss`、`UID`、`pgtables`、`oom_score_adj` 七个字段；第四段未必出现但很关键，是 `oom_reaper: reaped process ...` 或 `oom_reaper: unable to reap pid ...`，它说明受害者的地址空间是被异步收割的还是内核等不到它自己退出。

```text
# 类型一：全局 OOM
oom-kill:constraint=CONSTRAINT_NONE,nodemask=(null),cpuset=/,mems_allowed=0,global_oom,task_memcg=/system.slice/mysqld.service,task=java,pid=28672,uid=1000
Out of memory: Killed process 28672 (java) total-vm:25165824kB, anon-rss:18874368kB, file-rss:1048576kB, shmem-rss:0kB, UID:1000 pgtables:49152kB oom_score_adj:0

# 类型二：memcg OOM（容器）
oom-kill:constraint=CONSTRAINT_MEMCG,nodemask=(null),cpuset=/,mems_allowed=0,oom_memcg=/kubepods.slice/kubepods-burstable.slice/kubepods-burstable-pod8f1c.slice/cri-containerd-3a9e.scope,task_memcg=/kubepods.slice/.../cri-containerd-3a9e.scope,task=java,pid=45678,uid=0
Memory cgroup out of memory: Killed process 45678 (java) total-vm:8388608kB, anon-rss:7864320kB, file-rss:524288kB, shmem-rss:0kB, UID:0 pgtables:16384kB oom_score_adj:-997
```

第一行用 `constraint=` 与 `oom_memcg=` 或 `global_oom` 标明类型，这是判断「整机 OOM 还是容器 OOM」的唯一可靠依据；注意 `task_memcg=` 是受害者所在的 cgroup，它可能与 `oom_memcg=` 不同，后者是触发限额的那个 cgroup，定位时要以 `oom_memcg` 为准。

第二段里的进程表表头是 `[ pid ] uid tgid total_vm rss pgtables_bytes swapents oom_score_adj name`，单位是页，`pgtables_bytes` 例外，单位是字节；`rss` 是本轮计分的核心，`swapents` 解释「为什么一个 RSS 不大的进程分数不低」，`oom_score_adj` 那一列是排查「谁被保护、谁被惩罚」的直接证据。

读这张表时还要注意它是全局 OOM 打全机进程、memcg OOM 只打该 cgroup 内进程，两种情况下「该不该出现某个进程」本身就是线索；如果 `vm.oom_dump_tasks` 被设为 0，进程表会完全缺失，如果短时间内反复 OOM，`dump_header()` 外面的限流还可能抑制内存快照与进程表，只留下不走限流的 `Killed process` 那一行。

日志缺失时还可以从别处取证：`dmesg` 的环形缓冲在日志量大的机器上会覆盖旧内容，`journalctl -k --since` 或者持久化的 `kern.log` 才可靠；`/proc/vmstat` 的 `oom_kill` 只有总数没有主语；cgroup v2 的 `memory.events` 提供每个 cgroup 的累计次数，`memory.events.local` 只算本层，容器级 cgroup 会随容器退出消失，需要在重启前抓取或依赖监控采样。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["dmesg / journalctl -k 中的 oom-kill 行"] --> B{"constraint 字段？"}
    B -->|"CONSTRAINT_NONE"| C["全局 OOM：分母为整机 RAM+swap，候选集全机"]
    B -->|"CONSTRAINT_MEMCG"| D["memcg OOM：分母为 memory.max，候选集为 cgroup 内进程"]
    B -->|"CONSTRAINT_CPUSET / MEMORY_POLICY"| E["节点受限 OOM：分母缩到允许的节点集合"]
    C --> F["读 Tasks state：rss、swapents、oom_score_adj"]
    D --> F
    E --> F
    F --> G["读行刑行：anon-rss、file-rss、shmem-rss、pgtables"]
    G --> H["读 memory.events / .local 与 memory.peak"]
    H --> I["对齐 Pod 的 lastState.terminated.reason 与 exitCode"]
    I --> J["结合 RSS 趋势判断是大户自身泄漏还是邻居挤占"]

    classDef start fill:#50fa7b,stroke:#50fa7b,color:#282a36
    classDef step fill:#44475a,stroke:#bd93f9,color:#f8f8f2
    classDef bad fill:#ff5555,stroke:#ff5555,color:#f8f8f2
    class A start
    class B,C,D,E,F,G,H,I,J step
```

如图 5 所示，取证顺序是先用 `constraint` 定范围，再用进程表与行刑行定对象与内存构成，然后用 cgroup 事件与 Kubernetes 状态对齐时间线，最后结合 RSS 趋势判断是自身泄漏还是邻居挤占；顺序颠倒就会在错误的分母里算分数。

把常用的证据源与它们能回答的问题整理成一张表，复盘时可以按图索骥。

| 证据源 | 关键字段或命令 | 能回答的问题 | 陷阱 |
| :--- | :--- | :--- | :--- |
| `dmesg -T` 或 `journalctl -k` | `invoked oom-killer` 的主语 | 谁在申请内存 | 主语是触发者，不是判决对象 |
| 同上的 `oom-kill:` 行 | `constraint`、`oom_memcg`、`global_oom`、`task_memcg` | 哪种 OOM、发生在哪层 cgroup | `task_memcg` 可能与 `oom_memcg` 不同 |
| `Tasks state` 表 | `rss`、`swapents`、`oom_score_adj` | 当时谁占得多、谁被保护 | 页为单位，别当 KiB 读 |
| 行刑行 | `anon-rss`、`file-rss`、`shmem-rss`、`pgtables` | 死者的内存构成 | `total-vm` 只作参考 |
| `/proc/vmstat` | `grep -w oom_kill` | 整机历史累计 OOM kill 次数 | 全局计数，没有主语 |
| cgroup v2 | `memory.events`、`memory.events.local`、`memory.peak` | 该 cgroup 的 `oom`、`oom_kill`、`oom_group_kill` | 前者含后代，后者只算本层 |
| cgroup v2 | `memory.pressure` | 内存压力导致的停顿 | 压力高不等于已经被 OOM |
| Kubernetes | `lastState.terminated.reason`、`exitCode` | 是否 `OOMKilled`、退出码 | 137 不等于 OOM |

表格里的 `memory.peak` 是较新内核提供的峰值读数，配合 `memory.max` 可以判断容器是否曾经逼近限额；`memory.pressure` 则与 `systemd-oomd`、eviction、PSI 告警联动，三者与 `oom_kill` 计数的含义各不相同。

时间线的重建还要补上三类数据：进程级 RSS 趋势（`container_memory_working_set_bytes` 或 `process_resident_memory_bytes`）、节点级可用内存与 PSI（`node_memory_MemAvailable_bytes`、`node_pressure_memory_stalled_seconds_total`）、cgroup 的限额与峰值（`memory.peak`）；如果被杀进程的 RSS 在 OOM 前平滑上升，嫌疑在它自己，如果它平稳而邻居陡增，嫌疑在邻居。

这套工具链的用法我在 [[Linux/内存管理/09 内存观测与调优：从 free 到 NUMA、大页与 perf 的工具链|内存观测与调优]] 那一篇里有逐项展开，这里先记住判据：先看时间线与进程表的排序，再决定是修代码里的泄漏，还是修隔离与限额。

把常见的归因错误集中起来看，有四条几乎每个团队都会踩一次：第一条是「被杀的是我的进程，所以是我的进程有 bug」，实际上 OOM 的选择依据是「谁在账上占得多、谁的偏置高」，一个内存平稳、只占 3% 的服务完全可能因为邻居泄漏把整机吃穿而被判死。

第二条是「内存还有 free，就不该 OOM」，前面已经讲过，`free` 不含可回收缓存，容器 OOM 看的是限额，`MemAvailable` 高也不代表高阶连续页能分配出来；第三条是「OOMKilled 是 Kubernetes 杀的」，执行 SIGKILL 的是内核，kubelet 只是记录者与重启者，要限制容器的死亡边界得调 `memory.max`、`memory.high` 与 `memory.oom.group`，而不是 kubelet 参数。

第四条是「加了 `oom_score_adj=-1000` 就安全」，它只把某个进程从候选集里删掉，不增加物理内存，也不改变回收行为；范围错配时，在容器里给业务进程设 -1000 只影响容器内部的 memcg OOM，宿主级全局 OOM 依然按整机分母选人，容器边界在全局 OOM 里不存在。

如果整个 cgroup 的进程都是 -1000，memcg OOM 找不到人，`out_of_memory()` 返回 false，缺页反复重试，容器会僵死而不是退出；如果整机关键进程都是 -1000，全局 OOM 找不到人，内核只能 `panic("System is deadlocked on memory")`，豁免的代价从来不会消失，它只是被转移给了同机的其他进程。

还有些参数语义需要单独澄清：`panic_on_oom=1` 只对整机 OOM 生效，想强制任何容器越界都重启节点只能配 2，代价是任何容器越界都可能重启整节点；`oom_kill_allocating_task=1` 跳过选择直接杀当前分配者，省了扫描但可能误伤；`memory.oom.group=1` 适合「要么全活、要么全死」的多进程容器，通常设在 Pod 级 cgroup 上。

把配置按依赖顺序排好，比孤立地调某个参数更重要：先用 cgroup 限额把「内存能长到多大」框住，再用 `memory.high` 与 PSI 把「逼近边界时的行为」定义清楚，然后用 `oom_score_adj` 在不得不死一个时表达偏好，最后才考虑 `panic_on_oom` 这种全局兜底。

```ini
# systemd：把 OOM 偏好写在声明式配置里，而不是脚本里
[Service]
OOMScoreAdjust=-500
MemoryMax=6G
MemoryHigh=5G
ManagedOOMPreference=avoid
```

这段 systemd 配置把软上限、硬上限与 OOM 偏好都写进了单元文件，重启后仍然生效，`ManagedOOMPreference=avoid` 还会告诉 systemd-oomd 尽量避开这个单元。

```yaml
# Kubernetes：requests 与 limits 拉开差距才有 QoS 层级
resources:
  requests:
    memory: "2Gi"     # 决定 Burstable 的 adj 基准与调度
  limits:
    memory: "8Gi"     # 决定容器 memory.max 的边界
```

上面两段配置指向两个不同的层：systemd 的 `MemoryMax` 与 Kubernetes 的 `limits.memory` 决定容器边界，`OOMScoreAdjust` 与 QoS 决定的只是「在各自分母里谁先死」；需要明确的是，把 `requests` 与 `limits` 设成相等确实能得到 Guaranteed 与 -997 的节点级保护，但它对容器内的 memcg OOM 毫无帮助，这个组合在「限额刚好等于真实需求」时最危险。

限额外的保护伞也有代价，`memory.max` 调大意味着单容器可以吃更多内存、挤占邻居空间，调小意味着过早触发 memcg OOM、业务假死；`memory.high` 调大等于不节流，逼近硬限时才发现，调小会让业务长期在节流状态下运行、延迟变差；`oom_score_adj` 的负数方向给得太多会让整机无人可杀，正数方向给得太多会让批处理先死、长任务被中断。

比较稳妥的起点是按 P99 用量加 20% 到 30% 的余量设置 `memory.max`，把 `memory.high` 设在比 `memory.max` 低 10% 左右的位置，`oom_score_adj` 只给极少数进程 -500 以上的值，离线任务可以给 200 到 500，`panic_on_oom` 保持 0，只有无状态且能自动重启的节点才考虑 2；这些数字只是起点，最终要按业务的恢复成本与真实内存曲线校准。

`vm.overcommit_memory` 与 OOM 的关系也要说清楚：取 0 是启发式超额，取 1 把失败全部推后到缺页与 OOM，取 2 用 `CommitLimit` 严格核算并在 `mmap` 阶段返回 `ENOMEM`，适合「宁可早失败也不被神秘杀掉」的场景，代价是容量规划更紧、`fork` 大进程可能失败，而且它仍然挡不住内核对象与 page cache 引发的 OOM。

想验证「选谁」的规则，可以在测试机上用 cgroup v2 的临时 scope 造一次受控 OOM，给它一个很小的限额，在里面对内存施压，观察事件与日志。

```bash
# 造一个 512 MiB 限额的临时 scope，在里面吃内存
$ systemd-run --scope -p MemoryMax=512M -p MemorySwapMax=0 \
  bash -c 'exec python3 -c "a=[]
while True: a.append(bytearray(1024*1024))"'

# 另开一个终端观察事件与宿主日志
$ watch -n1 'cat /sys/fs/cgroup/system.slice/run-*.scope/memory.events 2>/dev/null'
$ dmesg -T | tail -20
```

上面这段演练把爆炸半径限制在临时 scope 内，`MemoryMax=512M` 决定分母，`MemorySwapMax=0` 禁止换出，`memory.events` 会看到 `max`、`oom` 与 `oom_kill` 依次增加；想验证 `panic_on_oom` 的语义差异，务必在虚拟机里做，把值设为 1 之后制造一次 memcg OOM，会看到机器没有重启，只是容器里的进程被杀，这个反直觉的结果比读十遍文档管用。

监控要与三种死法对齐：容器限额相关的 OOM 看 `memory.events` 的 `oom_kill` 与 `memory.peak` 的比值，逼近边界的风险看 `memory.high` 的触发次数与 `memory.pressure` 的停顿时间，节点级风险看 `MemAvailable` 与 PSI，而不是 `free`；阈值用比例而不是绝对值，因为容器场景的分母各不相同。

日志侧至少要保证两件事：内核日志被采集到宿主侧的统一日志系统，容器内的应用日志看不到 `oom-kill:` 行；Pod 的 `lastState.terminated.reason` 进入事件流，便于把「重启」与「OOMKilled 重启」分开统计，这样复盘时才能把「谁吃掉了内存」与「谁被判了死刑」分开回答。

**OOM 的功夫不在事后调参，而在事前把每个 cgroup 的边界与回收路径设计清楚。**

## 总结

在今天这篇文章中，我为你详细讲解了 OOM Killer 的触发链、`oom_badness` 的计算方式、全局与 memcg 两套范围、容器 OOM 的证据链，以及碎片、swap、overcommit 与 `mlock` 这些容易被误判的边界。

回顾整条主线，我们先从一次普通的缺页异常出发，沿着 `__alloc_pages_slowpath` 看到快速路径、后台回收、直接回收与内存紧缩层层失败后才轮到 OOM；接着拆开 `oom_badness` 的分子与分母，理解了 RSS、swap 页与页表如何计入占用，以及全局分母与 cgroup 限额如何让同一个进程名次翻转；然后我们对比了全局 OOM 与 memcg OOM 的入口、候选集、`panic_on_oom` 与 `oom_reaper`，落到了 `memory.max`、`memory.high`、`memory.events`、`memory.oom.group` 与 `OOMKilled` 的容器现场；最后把碎片、swap、overcommit、`mlock` 这些边界与一套从 `dmesg` 取证到配置顺序的方法串了起来。

**OOM Killer 并不理解业务语义，它只是把一个占用比值与一个配置偏置相加，在某个范围内取最大值；真正决定系统能否稳定的，是你在它出手之前把分母、候选集与内存回收路径安排成了什么样子。** 范围决定一切，同一个进程、同一份内存在全局 OOM 与容器 OOM 里的分母、候选集与名次都不同，`-1000` 在容器里能救命在宿主侧可能一文不值，`panic_on_oom=1` 能在整机 OOM 时重启却在容器 OOM 时保持沉默。

在下一篇文章 [[Linux/内存管理/07 大页内存 HugePage：TLB Miss的终极解法|大页内存 HugePage]] 中，我会继续讲物理内存管理的另一面，看看大页如何减少 TLB Miss、它为什么会带来碎片与 OOM 的新问题，以及透明大页与显式大页在工程上的取舍。

## 参考资料

1. Linux Kernel 源码，`mm/oom_kill.c`（v6.6）：`oom_badness()`、`oom_evaluate_task()`、`select_bad_process()`、`out_of_memory()`、`check_panic_on_oom()`、`constrained_alloc()`、`oom_kill_process()` 与 `oom_reaper`：https://github.com/torvalds/linux
2. Linux Kernel 源码，`mm/memcontrol.c`（v6.6）：`try_charge()`、`mem_cgroup_out_of_memory()`、`mem_cgroup_get_max()`、`mem_cgroup_get_oom_group()` 与 `memory.events` 的实现：https://github.com/torvalds/linux
3. Linux Kernel 源码，`fs/proc/base.c`（v6.6）：`proc_oom_score()` 与 `__set_oom_adj()`：https://github.com/torvalds/linux
4. Linux Kernel 文档，`Documentation/filesystems/proc.rst`：`oom_score_adj` 与 `oom_score` 的语义、导出区间说明：https://docs.kernel.org/filesystems/proc.html
5. Linux Kernel 文档，`Documentation/admin-guide/sysctl/vm.rst`：`panic_on_oom`、`oom_dump_tasks`、`oom_kill_allocating_task`、`overcommit_memory`、`min_free_kbytes`：https://docs.kernel.org/admin-guide/sysctl/vm.html
6. Linux Kernel 文档，`Documentation/admin-guide/cgroup-v2.rst`：`memory.max`、`memory.high`、`memory.events`、`memory.oom.group`、`memory.pressure`：https://docs.kernel.org/admin-guide/cgroup-v2.html
7. Kubernetes 源码，`pkg/kubelet/qos/policy.go`（v1.31）：`GetContainerOOMScoreAdjust()` 与各 QoS 类别的偏置常量：https://github.com/kubernetes/kubernetes
8. systemd 文档，`systemd-oomd.service` 与 `systemd.resource-control(5)`：`ManagedOOMPreference`、`ManagedOOMSwap`、`ManagedOOMMemoryPressure`：https://www.freedesktop.org/software/systemd/man/latest/
