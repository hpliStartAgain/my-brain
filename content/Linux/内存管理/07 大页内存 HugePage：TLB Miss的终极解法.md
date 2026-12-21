---
title: "07 大页内存 HugePage：TLB Miss的终极解法"
date: 2026-12-21
tags: [Linux, 内存管理, 性能优化, 内核]
keywords: [HugePage, HugeTLB, THP, khugepaged, hugetlbfs, mTHP, TLB, 页表遍历, order-9, COW, KSM, AnonHugePages]
aliases: [大页内存, HugePage, 透明大页, HugeTLB]
---

# 07 大页内存 HugePage：TLB Miss的终极解法

**摘要：**

在前面的文章里，我们沿着虚拟内存、物理内存管理与缺页异常走完了进程访存的前半程，也在 OOM Killer 那一篇里看到了内存耗尽时的终局，但在内存仍然充裕的机器上，还有另一笔经常被忽略的开销：每一次访存都要先把虚拟地址翻译成物理地址。本文从页表与 TLB 这两级查表结构讲起，算清四级页表遍历的成本与 2MB 大页把 TLB 覆盖范围放大 512 倍的算术，再分别拆开显式大页与透明大页两套机制：HugeTLB 用预分配的页池、hugetlbfs 与 surplus 池换取确定性，THP 用缺页路径、khugepaged 与 mTHP 换取零改造。接着我们走完 khugepaged 的合并流程与透明大页的拆分路径，看清 MADV_DONTNEED、fork 的写时复制、KSM 去重与碎片紧缩如何影响实际收益，最后落到 /proc/meminfo、vmstat 与 perf 的观测口径和三类技术栈的配置边界，回答大页到底买到了什么、又该在什么时候放弃它。文章里的数字都标明了是内核文档定义、架构常量还是示例推算，凡涉及具体配置的地方都给出验证命令与失效边界。

## 地址翻译的两本字典：页表与 TLB

在上一篇文章中，我为你详细讲解了 [[Linux/内存管理/06 OOM Killer：内存耗尽时内核如何做出生死抉择|OOM Killer]] 如何在内存耗尽时挑选受害者，也提到了 [[Linux/内存管理/04 内存回收：kswapd、LRU与直接回收的博弈|内存回收]] 与 Swap 机制如何把页帧腾出来，今天我们要换一个方向，看看内存在还够用的时候，Linux 如何让每一次访存跑得更快。

假设你在一台大内存数据库服务器上做压测，QPS 到了一定水位就不再上涨，CPU 使用率看着不高，磁盘也不忙，可 `perf stat` 里 `dTLB-load-misses` 一项却高得反常，这种情况通常不是代码写错了，而是地址翻译跟不上访存的节奏。

CPU 执行一条普通的访存指令时，第一步并不是去读数据，而是让 MMU 把指令里的虚拟地址翻译成物理地址，翻译结果要么已经躺在 TLB 这张小缓存里，要么就得沿着多级页表一级一级查下去。

理解大页为什么有用，只需要先看清这两样东西的容量与成本差了多少个数量级，因为大页做的事情本质上只有一件，就是让地址翻译在更粗的粒度上完成，把原本要翻好几层目录才能查到的映射压缩成一条更笼统的目录项。

x86-64 上最常见的四级页表把 48 位虚拟地址切成五段，前四段各 9 位用来索引一级页表，最后 12 位是 4KB 页内的偏移，所以每一级页表恰好有 512 个表项，每个表项占 8 字节，一张页表正好 4KB。

```c
/* 以 4 级页表为例，把虚拟地址拆成各级索引与页内偏移 */
#define PTE_SHIFT   12
#define PMD_SHIFT   21   /* 9 + 12，一个 PMD 表项覆盖 2MB */
#define PUD_SHIFT   30   /* 9 + 21，一个 PUD 表项覆盖 1GB */
#define PGD_SHIFT   39

pgd_t *pgd = pgd_offset(mm, addr);      /* 第 1 级：PML4 */
p4d = p4d_offset(pgd, addr);            /* 5 级页表展开后的一级 */
pud  = pud_offset(p4d, addr);           /* 第 2 级：PDPT */
pmd  = pmd_offset(pud, addr);           /* 第 3 级：PD */
pte  = pte_offset_kernel(pmd, addr);    /* 第 4 级：PT */
```

上面这段代码省略了锁与错误处理，只保留了地址翻译逐级向下找表项的骨架，`PMD_SHIFT` 与 `PUD_SHIFT` 两个常量恰好就是 2MB 与 1GB 的由来，因为它们表示从虚拟地址第几位开始由对应的表项来覆盖。

从这里已经能看出 2MB 与 1GB 这两个尺寸不是内核拍脑袋挑的，而是页表索引宽度天然决定的：一个 PMD 表项覆盖 `512 × 4KB = 2MB`，再往上一个 PUD 表项覆盖 `512 × 2MB = 1GB`，硬件大页正好就是这两个粒度。

内核在 6.x 里还支持 5 级页表，把虚拟地址扩展到 57 位，多出来的那一级只会让遍历更长，并不会改变 PMD 与 PUD 覆盖范围与页大小的对应关系，CPU 没有开启 LA57 时仍然按四级页表工作。

一次页表遍历要串行读四次内存，这四张表本身也是放在内存里的普通页，命中了 L1 或 L2 cache 时几十个周期就能走完，一路落到 DRAM 时每次访存按百纳秒计，四层串起来就是几百纳秒，比一次 TLB 命中的一两个周期贵出两个数量级。

如果机器上还跑着虚拟机，客户机的访存还要再经过一层 EPT 或 NPT 翻译，一次未命中可能变成十几次内存访问，这也是虚机宿主比裸机更在意大页的原因，[[Linux/KVM虚拟化与沙箱/03 虚拟机内存——NUMA、HugePages、Balloon 与宿主机内存压力|虚拟机内存]] 那一篇会把嵌套页表与 Balloon 一起展开。

TLB 是 MMU 内部一张容量很小的全相联或组相联缓存，存的是虚拟页号到物理页号的映射，各代 CPU 的条目数差异不小，但量级是稳定的：L1 dTLB 通常只有几十条，L1 iTLB 稍多一些，真正兜底的是指令与数据共享的 L2 TLB，也就是常说的 STLB，条目数在一千到三千这个量级。

把 STLB 的条目数按 1536 做一次示例推算，4KB 页下它最多覆盖 `1536 × 4KB = 6MB` 的地址空间，2MB 页下同样的条目数能覆盖 `1536 × 2MB = 3GB`，覆盖范围放大的倍数正好是页大小的比值 512。

这个 512 不是某个 CPU 型号的特性，而是 2MB 除以 4KB 的算术结果，所以你在规划时不必纠结具体微架构的条目数，只要知道大页把 TLB 的覆盖范围按页大小成比例放大就够了。

这里还藏着一个容易被忽略的约束，TLB 条目不是按页大小平均分配的，L1 dTLB 里能给 2MB 页用的条目往往只有 4KB 条目的零头，所以 2MB 的收益要用「可用条目数乘页大小」来算，而不是简单地把全部条目都当成大页条目。

同样一笔账也能解释 1GB 大页为什么在虚机与 DPDK 场景里更受欢迎，一个 PUD 表项覆盖 1GB，同样的 TLB 条目能覆盖的地址空间再放大 512 倍，而且 DMA 与嵌套页表需要的物理连续块只能由 1GB 页来提供。

不过 1GB 页的代价是刚性的，它要求启动时预留、要求 1GB 对齐、要求 CPU 支持 pdpe1gb，运行期几乎无法补齐，页内任何一个小对象的碎片浪费也是 1GB 起步，所以它适合固定大小的转发面与虚机内存，不适合通用应用堆。

不过覆盖范围不等于命中率，假设工作集有 64GB、访问完全随机，1536 条 2MB 表项只覆盖 3GB，命中率仍然很低，但每访问 2MB 才可能产生一次页表遍历，而 4KB 页每访问 4KB 就有一次潜在未命中，单位字节的遍历次数下降的仍然是 512 倍。

**大页收益的真正来源，是它把未命中的频率按页大小摊薄，而不是保证每次访存都在 TLB 里命中。** 工作集的局部性越好、访问越成块，摊薄的效果就越明显，完全随机的小粒度访问只能拿到「每 2MB 省下 511 次遍历」这一层收益。

除了容量，TLB 还有一笔容易被忽略的成本是失效与同步，页表项变化时内核要通过 TLB shootdown 通知所有可能缓存了这条映射的 CPU，部分 `munmap` 与 `mprotect` 触发的大页拆分还要连带做这件事，CPU 核数越多，这笔同步成本越高。

现代 CPU 还会并行发出多个页表遍历请求，并缓存中间层结果，这些机制把平均成本压下来，却压不掉本质：只要工作集显著大于 TLB 覆盖范围，未命中就会变成常态，每次未命中都要占用页表遍历器，与数据访存抢内存带宽。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["CPU 发出虚拟地址"] --> B{"TLB 中是否有该页映射"}
    B -->|"命中"| C["得到物理页号，访存完成"]
    B -->|"未命中"| D["MMU 从 CR3 取 PGD 基址"]
    D --> E["逐级读取 PML4、PDPT、PD、PT"]
    E --> F{"某一级是否为一个大页表项"}
    F -->|"PMD 大页，覆盖 2MB"| G["直接得到物理基址与页内偏移"]
    F -->|"PUD 大页，覆盖 1GB"| G
    F -->|"普通 PTE，覆盖 4KB"| H["得到物理页号"]
    G --> I["回填 TLB 并用大页条目记录"]
    H --> J["回填 TLB 并用 4KB 条目记录"]
    I --> C
    J --> C
```

如上图所示，页表遍历的成本取决于要读几级，而大页的本质就是让遍历在 PMD 或 PUD 这一级提前停下，把后面一两级页表省掉，TLB 里存一条大页映射就能覆盖 2MB 甚至 1GB。

```bash
$ perf stat -e dTLB-loads,dTLB-load-misses,iTLB-load-misses \
      -p $(pgrep -f mysqld) sleep 10
 Performance counter stats for process id '2317':
      1,284,930,512      dTLB-loads
         48,217,904      dTLB-load-misses          #    3.75% of all dTLB cache accesses
          1,930,442      iTLB-load-misses
```

这段输出里的 `dTLB-load-misses` 占 `dTLB-loads` 的比例是判断「值不值得折腾大页」的第一个入口，比例很低时先别急着改配置，比例居高不下且服务的工作集远大于几 MB 时，大页才值得进入排查清单，更完整的计数与采样方法可以参考 [[Linux/性能工程/04 CPU 性能分析——perf、火焰图与热点定位|CPU 性能分析]]。

既然 2MB 页在 TLB 覆盖上处处更优，为什么不干脆把所有分配都改成大页呢？原因有三条，每一条都会在后文的取舍里反复出现。

第一条是内部碎片，大页的最小分配单位就是整页，一个只写了几个字节的匿名区域也要占满 2MB，数据库 Buffer Pool 这种固定大小、长期驻留的结构取整浪费接近零，而一个 300KB 的小对象按 2MB 分配，浪费率就超过八成。

第二条是分配难度，2MB 连续物理内存在系统刚启动时几乎到处都是，跑上几个月之后要找到 order-9 的连续块就得靠回收与紧缩，[[Linux/内存管理/02 物理内存管理：Buddy System 与 Slab 分配器的设计哲学|Buddy System 与 Slab 分配器]] 那一篇讲过伙伴系统如何按 2 的幂管理空闲页，而 2MB 正好对应连续的 512 个页帧。

第三条是时机与粒度，2MB 页一旦映射，任何只涉及其中一小段的操作，比如部分 `munmap`、部分 `mprotect` 或者小粒度 `madvise(MADV_DONTNEED)`，都得先把大页拆成 512 个 4KB 页，拆本身要分配页表、重建反向映射并刷掉相关 TLB，成本并不小。

所以 Linux 并没有把 4KB 页换掉，而是提供了两条并存的大页路径，一条给愿意显式申领并承担规划成本的应用，另一条让内核在背后替普通匿名内存做决定，接下来我们就来看这两条路各自是怎么工作的。

## 两套机制的分岔：显式大页与透明大页

Linux 里说「用大页」，通常指的是两条互不相通的机制。一条叫显式大页，内核里叫 HugeTLB，由管理员预留页池、应用通过 `mmap` 或共享内存显式申领；另一条叫透明大页，也就是 Transparent Huge Pages，简称 THP，由内核在缺页或后台扫描时自作主张地把 4KB 页拼成 2MB 页。

显式大页的页池是「库存」，数量由 `vm.nr_hugepages` 写死，页从伙伴系统里被切出来之后只归大页子系统调度，不再参与常规的内存分配、回收与 swap，应用要用的每一页都从库存里取，库存不够就返回 `ENOMEM`，失败发生在明确的时刻、有明确的原因。

THP 的页是「临时凑的」，缺页时内核看情况分配一个 2MB 页，成功就用、失败就退回 4KB，已经映射成 4KB 的区域由后台线程 `khugepaged` 慢慢合并，分配的时刻由访问行为触发，能否成功取决于当时的碎片状况，失败往往只在计数器里留一个增量，应用完全不知情。

换句话说，两者的分野不在性能上限，而在决定权在谁手里：显式大页把决定权交给管理员与应用，换来确定性；THP 把决定权交给内核，换来零改造。**显式大页把成本交给规划，THP 把成本交给运行时，两者的差别本质上是确定性由谁承担。**

先看显式大页的池是怎么建起来的，最可靠的方式是内核启动参数，因为系统刚启动时物理内存几乎全是连续的，此时切出 order-9 的块成功率最高，等系统跑起来再想临时凑出几 GB 连续内存就要看运气了。

```bash
# GRUB_CMDLINE_LINUX：预留 2048 个 2MB 大页，即 4GB，默认页大小设为 2MB
hugepagesz=2M hugepages=2048 default_hugepagesz=2M

# 1GB 大页必须在启动时预留，x86 还需要 CPU 支持 pdpe1gb
default_hugepagesz=1G hugepages=8

# NUMA 机器按节点分配，0 号节点 1024 页，1 号节点 1024 页
hugepagesz=2M hugepages=0:1024,1:1024
```

这几行参数里，`hugepagesz` 与 `hugepages` 必须成对出现，`default_hugepagesz` 决定默认池的尺寸，NUMA 节点格式让大页按节点落到指定的内存上，避免进程被调度到另一个节点后承受跨节点访问，对延迟敏感的服务来说这一步与预留同样重要。

配置文件里的参数最终要落到 GRUB 或引导配置里，改完之后必须重启并用 `cat /proc/cmdline` 确认内核真的收到了这些参数，NUMA 节点编号写错时启动参数会被忽略，内核只在 dmesg 里留一行警告。

运行期也能调整池的大小，接口在 `/proc/sys/vm/nr_hugepages` 与 `/sys/kernel/mm/hugepages/hugepages-<size>kB/nr_hugepages`，前者只针对默认尺寸，后者可以按尺寸分别调整，适合同时维护 2MB 与 1GB 两个池的机器。

```bash
# 把默认尺寸的池调整到 2048 页
$ echo 2048 > /proc/sys/vm/nr_hugepages

# 读回实际值：写入成功不代表全部成功，这是最容易漏掉的一步
$ cat /proc/sys/vm/nr_hugepages
2048

# 按 NUMA 节点的内存策略下发，避免内核在节点间随机分配
$ numactl --interleave=all sh -c 'echo 2048 > /proc/sys/vm/nr_hugepages_mempolicy'

# 同时维护 1GB 池时，按尺寸查看
$ cat /sys/kernel/mm/hugepages/hugepages-1048576kB/nr_hugepages
8
```

写入 `nr_hugepages` 时内核会尽力把池调整到目标值，但拿不到足够连续内存的节点会被静默跳过，必要时从其他节点补，补不上就停在中途，所以规范动作是写完立即读回，并在 NUMA 机器上再看一眼 `/sys/devices/system/node/node*/meminfo` 里的 `HugePages_` 行。

系统跑过一段时间之后，想临时切出几 GB 的 order-9 连续块，成败取决于当时的高阶空闲块，内核会动用内存紧缩去搬运页面凑出连续空间，这个过程既慢又可能失败，所以预分配的本质是把成本挪到启动时一次性付掉。

1GB 大页把这个问题放大到了极端，要拿到 1GB 连续物理内存，系统必须从启动阶段就不把这些内存切碎，运行期几乎不可能凑出来，因此 1GB 池基本只能靠启动参数建立。较新的内核提供了 `demote` 接口，允许把 1GB 页拆成 512 个 2MB 页退回小尺寸池，但方向只是大拆小，解决不了小拼大。

当应用申请的页数超过 `nr_hugepages` 时，`vm.nr_overcommit_hugepages` 允许大页子系统从普通页池里临时切出 surplus 页顶上，应用释放后这些页归还普通池，用来缓解「预留多了浪费、预留少了失败」的两难。

但是 surplus 替代不了预留，它同样要求连续物理内存，碎片化时照样借不到，而峰值时刻往往正是内存最紧张的时候；更隐蔽的是缩容的副作用，把 `nr_hugepages` 调到低于在用页数时，内核会把超出的在用页转成 surplus，此后不再允许新的 surplus 分配，一次看似无害的缩容可能让后续申请全部失败。**预留量决定失败何时发生，surplus 只决定失败被推迟到什么时候。**

应用拿到这些页有三条常见路径，最简单的是匿名映射加 `MAP_HUGETLB`，需要指定尺寸时再与 `MAP_HUGE_2MB` 或 `MAP_HUGE_1GB` 组合，跨进程共享可以走 System V 共享内存的 `SHM_HUGETLB`，也可以用一个带 `MFD_HUGETLB` 标志的 `memfd_create()` 拿到可传递的文件描述符。

```c
/* 路一：匿名映射，页从默认尺寸的池里出 */
void *p = mmap(NULL, 4UL << 30, PROT_READ | PROT_WRITE,
               MAP_PRIVATE | MAP_ANONYMOUS | MAP_HUGETLB, -1, 0);

/* 路二：System V 共享内存，Oracle 的 SGA 走这条，需要配置 hugetlb_shm_group */
int shmid = shmget(IPC_PRIVATE, 4UL << 30, IPC_CREAT | SHM_HUGETLB | 0600);
void *q = shmat(shmid, NULL, 0);

/* 路三：memfd + hugetlb，得到一个可传递的 fd */
int fd = memfd_create("dbpool", MFD_HUGETLB | MFD_HUGE_2MB);
```

这三条路都有共同的对齐约束，映射大小与地址必须是大页尺寸的整数倍，`munmap` 长度不足一页时内核会返回 `EINVAL`，非 root 进程使用共享内存大页还需要把进程所在组写进 `/proc/sys/vm/hugetlb_shm_group`，否则 `shmget(SHM_HUGETLB)` 会被权限拒绝。

第四条路是 hugetlbfs，也是唯一能让文件落在大页上的方式，挂载选项里 `pagesize` 选池、`size` 封顶、`min_size` 保底、`nr_inodes` 限制文件数，`size` 与 `min_size` 这一对配额是治理的关键，前者防止单个租户吃光全池，后者保证应用启动时一定拿得到页。

```bash
# 挂载 2MB 页的 hugetlbfs，限制最多用 8GB 池，属主给数据库账号
$ mount -t hugetlbfs -o pagesize=2M,size=8G,min_size=2G,uid=1001,gid=1001,mode=1770 \
      nodev /dev/hugepages

# 文件创建在挂载点下就使用大页；读可以，写必须走 mmap
$ grep hugepages /proc/mounts
```

hugetlbfs 上的文件支持 `read` 却不支持 `write`，写入必须通过映射完成，这条限制让很多习惯把大页文件当普通文件写的工具直接失败，也要注意 `size` 写到上限时应用看到的是 `ENOSPC`，表现很像磁盘满，实际却是大页配额用尽。

`min_size` 的行为值得单独说明，挂载时内核会按它预留一批页，如果池里空闲页不够，挂载直接失败而不是降级，挂载之后随着文件分配与释放，预留数会动态调整，保证已分配页加预留页始终不低于 `min_size`。

```bash
$ grep -E 'HugePages|Hugetlb|Hugepagesize' /proc/meminfo
HugePages_Total:    2048
HugePages_Free:     1984
HugePages_Rsvd:       64
HugePages_Surp:        0
Hugepagesize:       2048 kB
Hugetlb:         4194304 kB
```

这段输出里 `Total` 是 2048 页，`Free` 是 1984 页，`Rsvd` 是 64 页，说明有 64 页已经被某个映射承诺使用但还没真正缺页，真正还能分给新映射的是 `Free - Rsvd` 的 1920 页，而不是 `Free` 本身。

预留不是免费的，进池的页从此退出常规分配，`MemFree` 与 `MemAvailable` 都会下降，空闲的池页不能被 `kswapd` 回收，也不能换出到 swap，内存真正紧张时这块缓冲用不上。在 6.x 上还要注意，大页池默认不记入 memcg 账本，除非挂载 cgroup2 时显式打开 `memory_hugetlb_accounting`，这个细节我在 [[Linux/内存管理/08 CGroups 内存子系统：容器内存隔离的底层实现|CGroups 内存子系统]] 那一篇里会再展开。

容器场景还多一层约束，cgroup v2 的 hugetlb 控制器用 `hugetlb.2MB.max`、`hugetlb.2MB.current` 与 `hugetlb.2MB.rsvd.*` 单独管理大页用量，它与 memory 控制器是两套账，父层要在 `cgroup.subtree_control` 里打开 `+hugetlb` 子层才看得到接口，只配 `memory.max` 管不到大页池。

再看透明大页的控制接口，全局开关在 `/sys/kernel/mm/transparent_hugepage/enabled`，读出来是一个带方括号的三选一列表，`always` 让所有匿名缺页都尝试分配 2MB，`madvise` 只对 `madvise(MADV_HUGEPAGE)` 标记过的区域生效，`never` 则完全不尝试。

从 6.7 开始，THP 支持多尺寸的 mTHP，开关变成了按尺寸分目录的 `/sys/kernel/mm/transparent_hugepage/hugepages-<size>kB/enabled`，每个尺寸可以取 `always`、`madvise`、`never` 或 `inherit`。默认只有 PMD 尺寸是 `inherit`，其他尺寸都是 `never`，而 6.1 与 6.6 这类较早的 LTS 只有顶层一个开关。

THP 的全局策略也可以用启动参数 `transparent_hugepage=madvise` 固定下来，或者在 systemd unit 里写 sysfs，注意这些开关只影响之后的分配，已经在运行的进程要重启才会按新策略重新缺页。

mTHP 的尺寸必须是基础页大小的 2 的幂，常见的有 16KB、32KB、64KB 与 128KB，它们仍然是 PTE 映射而不是 PMD 映射，收益来自更少的缺页与更大的物理连续块，TLB 条目覆盖的地址范围并不会像 PMD 大页那样一次扩大 512 倍。

THP 的作用范围并不止匿名内存，tmpfs 与 shmem 也可以使用大页，`/sys/kernel/mm/transparent_hugepage/shmem_enabled` 与 tmpfs 挂载选项 `huge=` 控制其策略，取值包括 `always`、`within_size`、`advise`、`never`，而普通文件页的大页化走的是通用大 folio 与 page cache 路径，与大页 TLB 的讨论要分开看。

缺页时拿不到 2MB 页要不要先紧缩，由 `/sys/kernel/mm/transparent_hugepage/defrag` 控制，它一共有 `always`、`defer`、`defer+madvise`、`madvise`、`never` 五档，当前内核文档标注的默认值是 `madvise`，含义是只对标记过 `MADV_HUGEPAGE` 的区域做直接回收与紧缩，其余区域走后台准备。

进程层面还有两条更细的控制，`prctl(PR_SET_THP_DISABLE, 1)` 让整个进程不用 THP 且配置会被 `fork` 与 `execve` 继承，`madvise(MADV_HUGEPAGE)` 与 `madvise(MADV_NOHUGEPAGE)` 控制具体地址范围，另外还有一个常被忽略的 `madvise(MADV_COLLAPSE)`，它会绕过全局开关强行合并 PMD 级大页，所以把 `enabled` 写成 `never` 并不等于系统里绝不会有透明大页。

| 维度 | 显式大页 HugeTLB | 透明大页 THP |
| :--- | :--- | :--- |
| 谁决定用不用 | 应用显式申领，管理员预留 | 内核按开关与访问行为自动决定 |
| 何时分配 | 预分配进池，申请时从池里取 | 缺页时分配，或 khugepaged 后台合并 |
| 支持的粒度 | 2MB、1GB 分池管理 | PMD 级 2MB，6.7 起另有 mTHP 尺寸 |
| 应用是否改造 | 需要换成 MAP_HUGETLB 或 hugetlbfs | 不需要，最多加 madvise 提示 |
| 失败的表现 | 返回 ENOMEM 或 SIGBUS，可观测 | 静默退回 4KB，只在计数器留痕 |
| 能否回收与 swap | 不能，池内页被永久占住 | 能，可拆、可换出、可迁移 |
| 碎片敏感阶段 | 预留阶段最敏感，启动时最可靠 | 全程敏感，决定缺页与合并成败 |
| 典型使用者 | Oracle、PostgreSQL、DPDK、JVM 显式大页 | 大堆 JVM、大数据 executor、存量服务 |

这张表里最需要记住的是失败表现与回收这两行：显式大页申请失败会明确返回 `ENOMEM`，页池里的页不可回收、不可 swap，换来的是可预算的容量；THP 失败往往只体现在 `thp_fault_fallback` 的增量上，它的页仍然是普通匿名页，可以拆、可以换出、可以迁移，换来的是弹性。

两条路径可以共存，hugetlbfs 挂载与 `MAP_HUGETLB` 的映射不经过 THP 的缺页路径，THP 的开关不会改变大页池的大小，`khugepaged` 也不会扫描大页映射，但它们在底层抢的是同一种资源，也就是 order-9 的连续块，这台机器上的两笔容量规划必须放在一起算。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["进程访问一个匿名虚拟地址"] --> B{"页表项是否已经建立"}
    B -->|"已建立"| C["TLB 命中或遍历已有页表"]
    B -->|"未建立，触发缺页"| D{"这块内存属于哪套机制"}
    D -->|"显式大页 MAP_HUGETLB 或 hugetlbfs"| E["从预留池或 surplus 池取 2MB 页"]
    E --> F{"池里还有可用页吗"}
    F -->|"有"| G["建立 PMD 级映射，池的 Free 下降"]
    F -->|"没有"| H["返回 ENOMEM 或 SIGBUS"]
    D -->|"普通匿名内存"| I{"THP 模式与 defrag 策略"}
    I -->|"always 且能拿到 order-9"| J["缺页路径直接给 2MB，thp_fault_alloc 加一"]
    I -->|"失败、未标记或 madvise 未命中"| K["退回 4KB，thp_fault_fallback 加一"]
    J --> L["khugepaged 不参与该映射"]
    K --> M["khugepaged 后续可能在后台合并"]
```

如上图所示，两条路径在缺页这一步就分岔了，显式大页从池里取页、失败可见，THP 在缺页时看能不能凑出连续块、失败静默退回，理解这个分岔之后，后面所有关于代价与监控的讨论都会顺理成章。

## 透明大页的账本：缺页、合并与拆分

接下来我们把 THP 的路径走一遍，因为它的代价几乎都藏在缺页与后台合并这两个动作里，而不是藏在配置项的表面语义里。

普通匿名缺页时，内核会走 `do_huge_pmd_anonymous_page()`，先尝试分配并记账一个 2MB 的大页，成功就建立 PMD 级映射，一次缺页把 512 个页的映射全部建好，失败则退回 4KB 路径并让 `thp_fault_fallback` 加一。

如果触发缺页的是一条读指令，内核还可以把这个区域映射到共享的大零页，一次也不分配物理内存，直到有写操作才真正分配，`use_zero_page` 就是控制这个行为的开关，这也是为什么读密集的大块映射有时看起来「已经用了大页」却没有占用对应内存。

缺页路径上的第一笔成本是分配，2MB 连续页比 4KB 难拿得多；第二笔是清零，2MB 的清零按内存带宽算在百微秒量级，4KB 只有它的 1/512 但要缺页 512 次，总成本仍然是 2MB 更低，这是一次大额付款优于 512 次小额付款的道理。

第三笔成本在失败之后，`defrag` 决定就此退回 4KB，还是先做一遍直接回收与紧缩再试，后一条路会把分配延迟的不确定性带进当前线程，`compact_stall` 与 `compact_fail` 就是这条路留下的痕迹。

缺页路径只处理新分配的内存，已经被映射成 4KB 的旧内存要靠 `khugepaged` 后台线程慢慢合并，它的工作循环是扫描匿名 VMA，找到连续的 4KB 映射区域，从伙伴系统申请一个 2MB 页，把 512 个页的内容拷贝过去，替换 PMD 表项，刷掉相关 TLB，最后释放旧的 512 个页。

默认参数下，它每次扫描 `pages_to_scan` 个页，默认是 4096 页，然后睡 `scan_sleep_millisecs` 毫秒，默认 10000 毫秒，换算下来一次扫描覆盖 `4096 × 4KB = 16MB` 的地址空间，每 10 秒一轮，平均每秒只扫 1.6MB。

这个速度慢得出乎意料，一台 64GB 内存的机器按数据量算，扫一遍要 `64GB ÷ 1.6MB/s`，大约 11 小时，这还是忽略进程数与多线程的示例推算，这说明 `khugepaged` 不是随时都在合并，对短生命周期进程几乎无用，只对长期驻留的大内存有意义。

这也解释了一个常见误会：应用在启动时一口气分配了几十 GB 堆，缺页路径已经把它映射成 2MB 大页，可如果访问模式稀疏、每个区域只碰几页，`khugepaged` 并不会把这些零散区域当成好东西，反而可能因为空页过多被延迟拆分。

参数上的分配也有同样的取舍，`alloc_sleep_millisecs` 默认 60000 毫秒，分配失败后要等一分钟才会再试，碎片环境下反复失败的扫描会浪费 CPU 与内存带宽，调小它意味着更频繁的重试与更高的后台占用。

合并的每一步都有代价，扫描要拿 `mmap` 锁，6.x 的部分路径改成了 per-VMA 锁来缓解竞争，拷贝 2MB 要占用内存带宽，替换 PMD 要遍历反向映射并给所有缓存了这些地址的 CPU 发 TLB 失效中断，单次停顿在几十微秒到毫秒级，发生在后台线程里却会通过锁竞争与带宽影响应用。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["khugepaged 按 pages_to_scan<br/>扫描匿名 VMA"] --> B{"区域内已驻留页数<br/>是否满足 max_ptes_none"}
    B -->|"不满足"| C["跳过，计入<br/>collapse_exceed_none_pte"]
    B -->|"满足"| D{"swap 页与共享页<br/>是否超过阈值"}
    D -->|"超过"| E["跳过，计入对应计数器"]
    D -->|"未超过"| F["申请一个 2MB 页"]
    F -->|"失败"| G["thp_collapse_alloc_failed<br/>等 alloc_sleep_millisecs 再试"]
    F -->|"成功"| H["拷贝 512 页内容<br/>替换 PMD 表项"]
    H --> I["刷新 TLB 与反向映射<br/>释放旧的 4KB 页"]
```

如上图所示，`khugepaged` 的每一次合并都要先过空页阈值、swap 阈值与共享页阈值三关，再过分配这一关，任何一关失败都会留下对应的计数器，这也是为什么排查合并率低时要按计数器逐项对照，而不是只看 `pages_collapsed` 一个总数。

`max_ptes_none` 这个参数值得单独说，它限制一个 2MB 区域里允许多少个空页，默认值是 511，意味着一个 2MB 区域里只要有一页真正驻留，`khugepaged` 就可能把它合并成 2MB，剩下 511 页全部是零填充的空位。

这个默认值在最大化合并率的同时，也让内存放大变得容易，一个每 2MB 只碰一个字节的数据结构，合并后要占满 2MB，把它调成 0 就要求 512 页全部驻留才合并，内存放大消失，合并率也随之下降。

内核还给了 `shrink_underused` 与 `max_ptes_none` 配合来回收这种低效大页，内存压力下，如果一个大页里的零页比例超过阈值，它会被放进延迟拆分队列，由 `thp_deferred_split_page` 统计，压力继续上升时真的拆开释放，这个机制缓解了内存放大却不能消除它。

拆分是 THP 的另一条成本线，大页一旦被局部操作碰到，比如部分 `munmap`、部分 `mprotect` 或者小粒度 `madvise(MADV_DONTNEED)`，内核要先调用 `split_huge_pmd` 分配一张 PTE 表，把 2MB 拆成 512 个 4KB 页，重建反向映射并刷 TLB。**THP 最容易被忽略的代价不是分配失败，而是合并与拆分在内存放大和页表抖动之间来回拉锯。**

拆完之后，原本一个 PMD 表项覆盖的 2MB 变成 512 个 PTE 表项，页表占用的内存放大 512 倍，TLB 覆盖范围退回 6MB 量级，`thp_split_pmd` 记录 PMD 拆成 PTE 表的次数，`thp_split_page` 记录整个大页被拆回小页的次数，后者往往意味着收益已经被抵消。

拆分也分两个层次，`thp_split_pmd` 只把 PMD 映射拆成 512 个 PTE 表项，物理页仍然可以是复合页，`thp_split_page` 则是把物理大页真的拆成 512 个独立页，前者常见于 `mprotect` 与局部 `munmap`，后者更常见于回收与换出，两者的代价都不是一个量级。

大页与 swap 的交互也有版本差异，较新的内核支持把整个 2MB 页一次换出、一次换入，`thp_swpout` 记录整页换出，`thp_swpout_fallback` 记录因为拿不到连续 swap 空间而先拆分再换出的次数，后者偏高时大页在换页压力下基本没有收益。

分配器选择哪一条归还路径，决定了它与大页的冲突程度，`madvise(MADV_DONTNEED)` 是确定性的、立即释放的，jemalloc、tcmalloc 与 Go 运行时的 scavenger 都靠它把空闲内存还给系统，而它们归还的粒度通常是 4KB 或几十 KB 的 span，几乎不可能恰好是一个 2MB 大页。

于是绝大多数归还都会先走拆分再丢弃，投入是分配页表、重建映射与刷 TLB，产出只是丢掉几页，更麻烦的是拆分之后 `khugepaged` 若再想把它合并回来，又要走一遍分配、拷贝与失效。**小粒度 MADV_DONTNEED 与大页天然不兼容，分配器每归还几页，就可能把刚合并的 2MB 大页拆回 512 个小页。**

```c
/* 分配器归还一段 4KB 对齐的地址：大页必须被拆开才能只丢弃其中几页 */
madvise(addr, len, MADV_DONTNEED);

/* 与之相对，MADV_FREE 只是标记可回收，压力来了才真正释放 */
madvise(addr, len, MADV_FREE);
```

上面这段调用就是运行时归还内存的日常动作，它看起来只有一行，落到大页上却意味着一次先拆后丢的完整流程，所以判断 THP 收益时不能只看 `AnonHugePages` 有多少，还要看这些大页是不是刚合并完就被拆掉了。

判断一个应用是不是处在「THP 收益被自己抵消」的状态，可以看 `thp_split_page` 与 `thp_fault_alloc` 加 `thp_collapse_alloc` 的比值，长期偏高说明刚合并好的页不断被拆回去，关掉 THP 反而更稳定；比值很低说明大页被稳定使用，`khugepaged` 的扫描成本可以接受。

Redis 就是这种冲突最典型的例子，它靠 `fork` 做 RDB 快照，`fork` 之后写时复制的单位是页，4KB 页下改一个字节复制 4KB，2MB 页下改一个字节复制 2MB，放大倍数正好 512，快照期间父进程的写入一旦分散，额外内存会以十 GB 计。

更麻烦的是 Redis 自己那套降低 COW 成本的对冲手段会在 THP 开启时主动放弃，`dismissMemoryInChild()` 与 `dismissObject()` 的第一行判断都是「THP 开启时直接返回」，因为 `MADV_DONTNEED` 在 2MB 大页上无法只丢掉对象占用的那几页，要么整页丢弃，要么先拆分，成本都高于收益。

完整的 COW 机制与容量公式我在 [[中间件/Redis/Redis设计与实现/07 RDB 持久化——快照的 fork 与 COW 机制|RDB 持久化]] 那一篇里展开过，这里只强调结论：凡是「大块分配、小粒度归还、靠 fork 做快照」的运行时，THP 的代价都会沿着页大小放大 512 倍，这就是 MySQL 社区建议关闭 THP、改成显式大页的原因。

Memcached 与各种 fork 快照型缓存同理，判断的关键不是它用了多少内存，而是快照期间父进程写脏了多少 2MB 区域，写脏区域越多、COW 额外内存越接近按大页粒度统计的上界，容器里这就是一次真实的 OOM 风险。

KSM 是另一个会把大页收益搅浑的机制，它的全称是 Kernel Samepage Merging，进程用 `madvise(MADV_MERGEABLE)` 标记匿名区域之后，内核线程 `ksmd` 会周期性地扫描这些区域，对 4KB 页做内容哈希，内容完全相同的页只保留一份、映射到多个进程，页表改为只读，谁要写就触发一次写时复制。

KSM 与 THP 的目标正好相反，KSM 追求把重复的页合并到 4KB 粒度，THP 追求把 4KB 页拼成 2MB，`ksmd` 遇到复合大页需要先拆开才能参与比较与合并，两者同时开启时会互相拆台，而且合并后的页在第一次写入时还要多付一次 COW 缺页。**KSM 与 THP 追求的是相反的粒度，同时开启时拆页与合并都会互相抵消。**

所以 KSM 适合的是「内容高度重复、合并后长期只读」的场景，比如同一发行版的容器镜像页、虚拟机里的零页与基础库页，而不适合频繁写入的堆。它的代价是 `ksmd` 扫描占用的 CPU、合并后的 COW 缺页以及内存峰值的不确定性，可以用 `/sys/kernel/mm/ksm/run`、`pages_to_scan` 与 `sleep_millisecs` 控制扫描节奏，并用 `pages_shared` 与 `pages_sharing` 核对收益。

KSM 还允许进程用 `madvise(MADV_UNMERGEABLE)` 退出合并，`/sys/kernel/mm/ksm/pages_unshared` 与 `pages_volatile` 分别记录被扫描过但无法合并、以及内容反复变化导致合并失效的页数，这两个数长期偏高时，KSM 的扫描基本是在空转。

`ksmd` 的默认扫描节奏是每轮扫描 `pages_to_scan` 页后睡 `sleep_millisecs` 毫秒，调快它会让 CPU 占用上升、合并窗口变短，调慢它则可能让重复页在生命周期里根本没被扫到，KSM 的收益与进程生命周期强绑定。

```bash
# 打开 KSM 并观察收益：pages_sharing 大于 pages_shared 说明确有共享
$ echo 1 > /sys/kernel/mm/ksm/run
$ cat /sys/kernel/mm/ksm/pages_shared /sys/kernel/mm/ksm/pages_sharing
$ cat /sys/kernel/mm/ksm/sleep_millisecs
20
```

这段输出里 `pages_shared` 是被合并后保留的物理页数，`pages_sharing` 是映射到这些页上的引用次数，两者按 4KB 换算就能估算节省了多少内存，`sleep_millisecs` 默认是 20 毫秒，调小会让扫描更激进，CPU 占用也随之上升。

对具体技术栈来说，MySQL 的 Buffer Pool 适合显式大页加关闭 THP，Percona 的对应变量是 `innodb_huge_pages`，配置之后要在 `/proc/<pid>/smaps` 里确认映射的 `KernelPageSize` 是 2048 kB，而不是只看参数有没有写进去。

JVM 在这一件事上有两条完全独立的开关，容易混淆：`-XX:+UseTransparentHugePages` 让 JVM 调用 `madvise(MADV_HUGEPAGE)` 依赖 THP，`-XX:+UseLargePages` 配 `-XX:LargePageSizeInBytes` 走的是显式大页，后者需要预先预留池，两个开关混用不报错，却可能一条路都没走通。

```bash
# 两条路线的启动参数，注意不要混用
$ java -XX:+UseTransparentHugePages -jar app.jar

# 先预留好 2MB 池，再让 JVM 用显式大页，并在启动时触满整个堆
$ java -XX:+UseLargePages -XX:LargePageSizeInBytes=2m -XX:+AlwaysPreTouch -jar app.jar
```

`-XX:+AlwaysPreTouch` 会在启动时把整个堆逐页触一遍，让所有页在启动阶段完成分配与合并，运行期缺页抖动消失，代价是启动变慢、RSS 立刻顶到堆上限，把它误当性能开关打开又不给容器留启动余量，是容器化 JVM 被 OOM 杀掉的常见原因。

Redis 的结论更干脆：不用大页，关掉 THP，如果容器里改不了宿主的全局开关，就用 `disable-thp yes` 让进程调用 `prctl(PR_SET_THP_DISABLE, 1)`，验证要读进程自己的 `smaps_rollup`，而不是读全局 `/sys` 文件，后者在容器里通常还是只读挂载的宿主视图。

## 内存碎片：连续的 2MB 从哪里来

大页的一切不确定性，最终都可以归结为一个问题：此刻能不能从伙伴系统里拿到一块连续的 2MB，这个问题在系统刚启动时几乎总是「能」，在跑了三个月的机器上则要看碎片的脸色。

伙伴系统按 2 的幂管理空闲页，2MB 连续内存对应 order-9，也就是 512 个连续页帧，分配器只在自己管理的高阶空闲链表非空时才可能满足请求，链表为空时要么等回收与紧缩腾出空间，要么直接失败。

```bash
# 每一列是 order 0 到 10 的空闲块数量，重点看 order 9 与 order 10 两列
$ cat /proc/buddyinfo
Node 0, zone      DMA      1      1      1      0      2      1      1      0      1      0      0
Node 0, zone   Normal   1024    512    256    128     64     32     16      8      4      2      0

# 更细的碎片指数：值越接近 1，说明该 order 越难分配
$ sudo cat /sys/kernel/debug/extfrag/extfrag_index | head -3
Node 0, zone   Normal -1.000 -1.000 -1.000 -1.000 0.950 0.980 0.992 0.997 0.999 1.000 1.000
```

这段输出最容易误读的地方在于，`MemFree` 还有几十 GB 与拿不到连续 2MB 并不矛盾，空闲页分散在低阶链表里，order-9 那一列只有个位数时，THP 的同步分配就基本要靠紧缩，`compact_stall` 一定会涨；反过来 order-9 有几百页，说明当时的环境还算健康。**碎片不是内存真的不够，而是足够多的空闲页分散在低阶链表里，凑不出一块连续的 order-9。**

判读 `buddyinfo` 要看趋势而不是单次快照，连续几分钟采样里 order-9 长期枯竭，配合 `extfrag_index` 接近 1 的高阶值，就能确认碎片已经成了问题，而不是某一次分配恰好撞上了高峰期。

碎片的来源主要有四类，第一类是长期运行、大小混杂的分配，4KB 与各种高阶请求交错，高阶链表被逐渐打碎；第二类是 Page Cache 与匿名页交错，释放后留下的空洞无法自动拼回连续块；第三类是不可迁移页，`mlock`、DMA 缓冲与被驱动 pin 住的页紧缩搬不动；第四类是 hugetlb 池自身切走的大块。

紧缩的原理是把可迁移页搬到别处、凑出连续空间，它对付得了匿名页与文件页，对付不了被 `mlock` 锁住、被驱动 pin 住或者属于 hugetlb 池的页，这些页在地址空间里形成搬不动的钉子，连续块就绕不过去，`compact_unevictable_allowed` 允许紧缩搬动部分不可回收页，但 `mlock` 页仍然除外。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["内核需要一块 2MB 连续内存"] --> B{"order-9 空闲链表是否非空"}
    B -->|"有"| C["直接分配成功<br/>thp_fault_alloc 或 thp_collapse_alloc"]
    B -->|"没有"| D{"defrag 档位"}
    D -->|"never"| E["立刻退回 4KB<br/>thp_fault_fallback 加一"]
    D -->|"defer"| F["唤醒 kswapd 与 kcompactd<br/>当前请求退回 4KB"]
    F --> G["后台紧缩产生连续块<br/>留给后续缺页或 khugepaged"]
    D -->|"always 或 madvise 命中"| H["同步直接回收加紧缩<br/>compact_stall 加一"]
    H -->|"成功"| C
    H -->|"失败"| I["compact_fail 加一<br/>退回 4KB 或直接回收加剧"]
```

如上图所示，拿到 2MB 连续块的三条结局分别对应不同的时间成本，`defer` 把成本交给后台、`always` 把成本压在当前线程，`never` 则干脆退回 4KB，同一份碎片环境下，选哪一档决定的是延迟在什么时候、由谁来承担。

当缺页遇到分配失败时，`defrag` 档位决定了谁来承担这份成本，`defer` 把紧缩交给后台的 `kswapd` 与 `kcompactd`，当前请求以 4KB 快速返回，业务不受影响，但这次大页就算没了；`always` 把紧缩放在应用线程里，成功了这次有大页，失败了这个线程等了几十毫秒还是只有 4KB。

较新的内核提供了主动紧缩，在后台按阈值提前整理内存，而不是等到有人请求大页时才动手，`/proc/sys/vm/compaction_proactiveness` 控制激进度，设为 0 表示关闭，调大会增加后台 CPU 与内存带宽开销，减少分配时的停顿。

这两个参数是把碎片问题前移的手段，代价是持续的 CPU 与内存带宽开销，它们不改变结论，只改变结论发生的时间：碎片要么在后台被持续整理，要么在业务线程里被临时整理，没有第三条路。

混部场景还多一层争抢，显式大页预留时从伙伴系统里切走的是 order-9 的连续块，THP 缺页时想拿的也是 order-9 的连续块，一台机器上预留了几十 GB 的 2MB 大页之后，留给 THP 的连续内存变少，THP 的分配失败率会上升，`thp_fault_fallback` 与 `compact_stall` 一起变难看。

一笔直觉上的量化是，一台 256GB 的机器上预留 64GB 的 2MB 池，等于把物理地址空间切出三十二个 2GB 的大洞，还要按 NUMA 节点分布，THP 想在剩下的碎片里找 2MB 连续块，成功率会明显低于纯 4KB 负载的机器。

所以一边跑着要用显式大页的数据库、一边跑着指望 THP 的 JVM 时，两边的容量规划必须一起算，不能各算各的；同样，内存热插拔与故障隔离遇到大页池也会更麻烦，池内页不是随便就能搬走的，规划时要把运维动作的余量留出来。

这四类来源里最麻烦的是不可迁移页，它们不是「暂时搬不动」，而是根本不能被紧缩搬运，长期运行之后会在物理地址空间里形成一个个固定空洞，当申请要求越来越大的连续块时，能凑出的空间只会越来越小。

紧缩本身也不是免费的，它要拷贝页、改页表、刷 TLB，而拷贝需要空闲内存作为中转，内存越紧张越难做，因此高压力下会出现「越缺内存越难紧缩成功」的悖论，`compact_fail` 存在的意义就是告诉你系统已经进入这个状态。

想看紧缩到底发生在谁身上，可以用 `perf` 或 ftrace 观察页分配与紧缩相关事件，把 `compact_stall` 的增量与业务延迟曲线对齐，如果两者同步抬升，说明延迟尖刺来自同步紧缩，而不是应用自己的 GC 或锁。

NUMA 机器上碎片是分节点看的，每个节点的 buddyinfo 各自独立，一个节点 order-9 枯竭而另一个节点还有余量，THP 的本地分配仍然会失败，跨节点补页会带来延迟与带宽损失，`numactl` 绑定与节点级余量检查在混部里很必要。

主动紧缩默认的激进度在 6.x 上是 20 这个量级，它会在后台按碎片指数逐块整理，代价是持续的 CPU 与内存带宽占用，调高它适合延迟敏感但 CPU 有余量的服务，调低它或者关掉它适合 CPU 已经吃紧、宁可接受同步紧缩抖动的批处理负载。

显式大页的预分配与 THP 的同步紧缩解决的是同一个问题，用了相反的思路，前者把成本挪到启动时一次性付掉，后者把成本留到每次缺页时临时付，还可能付不掉；运维上偏好前者的人，本质上是偏好延迟可预期，偏好后者的人，本质上是偏好不用规划。

这也解释了一个看似矛盾的现象：有些机器内存看起来还剩很多，THP 的实际命中却一直不理想，原因不在开关，而在碎片已经让 order-9 变成了稀缺资源，此时继续调大 `pages_to_scan` 只会让 `khugepaged` 做更多无效功。

## 观测、边界与调优：确认大页真的生效

大页相关的排障，一半的误判来自读错了数，`/proc/meminfo` 里与 HugePage 相关的字段一共有六行，加上几行 THP 统计，语义各不相同，先把这几个数读对，再谈调优。

`HugePages_Total` 是当前池中的大页总数，含 surplus；`HugePages_Free` 是池中尚未分配的页数；`HugePages_Rsvd` 是已被应用承诺使用、但尚未发生缺页的页数；`HugePages_Surp` 是池中超出 `nr_hugepages` 的页数；`Hugepagesize` 是默认大页尺寸；`Hugetlb` 是所有尺寸大页占用的总内存。

由这几个定义可以直接推出三个算式，在用页数等于 `Total - Free`，可再分配页等于 `Free - Rsvd`，配置的池量等于 `Total - Surp`，第一个回答应用到底占了多少页，第二个回答新进程还能拿到多少页，第三个回答你配的 `nr_hugepages` 到底是多少。

`Hugetlb` 与 `Total × Hugepagesize` 的差别在同时配了 2MB 与 1GB 池的机器上会非常明显，`Total` 与 `Hugepagesize` 只描述默认尺寸，1GB 池的占用只体现在 `Hugetlb` 里，只看前两行就断言「大页没被用」，是混用尺寸场景里的经典误判。

`HugePages_Surp` 大于零只有三种成因，第一种是超额借出，说明预留量算少了，处置是加大预留并重启应用；第二种是缩容造成，把 `nr_hugepages` 调到低于在用页数后，内核把超出的在用页转成 surplus 并关闭新的 surplus 分配；第三种是释放延迟，应用退出后 surplus 页归还普通池需要时间，观察一个采样周期即可排除。

验证进程真的拿到了大页，要看 `/proc/<pid>/smaps` 或 4.14 之后才有的 `/proc/<pid>/smaps_rollup`，前者逐段列出映射，后者一次给出汇总，读一次就能拿到进程级的用量，成本远低于逐段读 `smaps`。

显式大页的判据是映射里出现 `KernelPageSize: 2048 kB` 且全局 `HugePages_Free` 随启动下降，THP 的判据是 `AnonHugePages` 非零，`THPeligible` 为 1 表示该区域可合并，`ShmemPmdMapped` 与 `FilePmdMapped` 则对应 tmpfs 与文件页的大页。

```bash
$ grep -E 'HugePages|Hugetlb|Hugepagesize' /proc/meminfo
HugePages_Total:    21504
HugePages_Free:     1024
HugePages_Rsvd:       17
HugePages_Surp:        0
Hugepagesize:       2048 kB
Hugetlb:        44040192 kB
```

假如这台机器上 mysqld 启动前 `Free` 是 21504，启动后掉到 1024，说明它拿走了 20480 个 2MB 页也就是 40GB，与 `innodb_buffer_pool_size=40G` 对齐；如果 `Free` 没怎么变而进程又很慢，那就是应用根本没有接入大页。

预留过量时，`MemAvailable` 会明显小于应用用量之外的期望值，`kswapd` 面对空闲大页池无页可回收，系统提前进入直接回收与 OOM，这类容量事故在数据库机器上并不少见，预留量要按实际申请峰值而不是按机器总内存的一个整数百分比来定。

同时配置 2MB 与 1GB 两个池时，`Hugepagesize` 只反映默认尺寸，必须逐个读 `/sys/kernel/mm/hugepages/hugepages-1048576kB/` 下的 `nr_hugepages`、`free_hugepages` 与 `surplus_hugepages`，按节点再看 `/sys/devices/system/node/node*/hugepages/`，否则很容易漏掉 1GB 池的问题。

线上落地时还要把配置写进基础设施而不是留在某个 shell 历史里，启动参数进 GRUB 或 cloud-init，sysfs 参数进 systemd unit 或配置管理，否则一次重启就把 `nr_hugepages` 与 THP 策略打回默认值，这类「昨天还好今天又慢了」的故障几乎都出在这里。

```bash
# 1. 全局池：配了多少、用了多少、有没有超额
$ grep -E 'HugePages|Hugetlb|Hugepagesize' /proc/meminfo

# 2. 每个尺寸的实际池，确认 1GB 池是否被漏看
$ for d in /sys/kernel/mm/hugepages/hugepages-*; do
    echo "$d: $(cat $d/nr_hugepages) total, $(cat $d/free_hugepages) free"
  done

# 3. THP 模式与 defrag 档位，方括号里是生效值
$ cat /sys/kernel/mm/transparent_hugepage/enabled
always [madvise] never
$ cat /sys/kernel/mm/transparent_hugepage/defrag
always defer defer+madvise [madvise] never

# 4. 目标进程实际拿到了什么
$ grep -E 'KernelPageSize|MMUPageSize|AnonHugePages|THPeligible' /proc/$(pgrep -f mysqld)/smaps_rollup
KernelPageSize:     2048 kB
MMUPageSize:        2048 kB
AnonHugePages:         0 kB
THPeligible:           0
```

这段序列里第 4 步是最重要的一步，前几步只能说明系统具备条件，第 4 步才能说明这个进程真的用上了；两者的差别往往是排查里最常见的那半小时的来源，尤其是那种内核参数配得很漂亮、池子却一直空着的机器。

`/proc/vmstat` 的计数器把 THP 的成败拆得很细，`thp_fault_alloc` 在缺页成功拿到 2MB 时加一，`thp_fault_fallback` 在缺页退回 4KB 时加一，`thp_collapse_alloc` 与 `thp_collapse_alloc_failed` 记录后台合并的产出与失败，`thp_split_page` 与 `thp_split_pmd` 记录拆分，`compact_stall` 与 `compact_fail` 记录紧缩造成的停顿与失败。

读这组计数器的正确方式是看增量与比例，而不是看绝对值，`thp_fault_fallback` 除以 `thp_fault_alloc` 与 `thp_fault_fallback` 之和得到缺页时的失败率，长期偏高说明分配环境不健康，`compact_stall` 在单位时间内的增量与业务延迟曲线对齐，就能把抖动归因到紧缩上。

```bash
$ grep -E 'thp_|compact_' /proc/vmstat
thp_fault_alloc 128420
thp_fault_fallback 9312
thp_collapse_alloc 20411
thp_collapse_alloc_failed 318
thp_split_page 6402
thp_split_pmd 11730
compact_stall 184
compact_fail 22
```

上面这组读数里，缺页失败率大约在 6.8% 这个量级，后台合并失败数远小于成功数，说明碎片压力还可控；但 `thp_split_page` 有 6402 次、`thp_split_pmd` 有 11730 次，相对于约 14.8 万次大页分配并不算低，值得对照应用是否存在频繁的小粒度归还或局部 `mprotect`。

内核 6.7 之后的 mTHP 不完整计入 `AnonHugePages`，判断多尺寸大页要看 `/sys/kernel/mm/transparent_hugepage/hugepages-<size>kB/stats` 下的 `anon_fault_alloc`、`anon_fault_fallback`、`collapse_alloc` 与 `split`，否则你会看到 THP 明明开着而全局统计几乎为零的怪现象。

`khugepaged` 的产出也要看，`/sys/kernel/mm/transparent_hugepage/khugepaged/pages_collapsed` 记录合并进度，`full_scans` 记录完成过多少轮全量扫描，扫描轮次涨得很快、合并产出很少，说明扫描在做无效功，多半是进程多、VMA 碎或者内存本来就在频繁变化。

还有一个经常被忽略的观测入口是 `perf`，`dTLB-load-misses`、`dTLB-store-misses`、`iTLB-load-misses` 以及 `page-faults` 能告诉你收益到底有没有兑现，配置改动前后各采一组同样负载的数据，比看任何单次读数都有说服力，工具链的用法在 [[Linux/内存管理/09 内存观测与调优：从 free 到 NUMA、大页与 perf 的工具链|内存观测与调优]] 那一篇里还会展开。

需要明确的是，`perf stat` 看到的 TLB 未命中率只说明地址翻译是嫌疑之一，它不直接等于业务收益，正确的验证方式是固定负载与并发，对比改动前后的吞吐、P99 与 `dTLB-load-misses` 三组数据，只有三者同时改善，大页才算真的解决了问题。

JVM 的验证同样要落到 `smaps_rollup`，堆映射的 `KernelPageSize` 是 2048 kB 说明走的是显式大页，`AnonHugePages` 非零说明走的是 THP，两个都是零说明两条路都没走通；`AlwaysPreTouch` 下还要确认启动后的 RSS 没有超出容器 limit，否则会在启动阶段就被 OOM 截断。

PostgreSQL 的 `huge_pages` 提供 `try`、`on`、`off` 三态，`on` 在预留不够时直接启动失败，比运行期退化成 4KB 更容易暴露问题；把这种「启动期显式失败」当成配置原则，比在运行期靠监控猜有没有生效要可靠得多。

容器平台还要把大页用量纳入配额与监控，`hugetlb.2MB.max` 触顶时应用看到的是申请失败而不是容器被杀，这与 `memory.max` 的 OOM 语义完全不同，排障时要先确认 `HugePages_Surp` 与 hugetlb 控制器计数，再去看内存控制器。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["全局配置与池余量"] --> B["/proc/meminfo 与 per-size sysfs"]
    B --> C{"池里真的有用量吗"}
    C -->|"没有"| D["检查应用是否接入 MAP_HUGETLB 或 hugetlbfs"]
    C -->|"有"| E["进程级核对 smaps_rollup"]
    E --> F{"KernelPageSize 或 AnonHugePages"}
    F -->|"显式大页生效"| G["用 perf 对比改动前后的 dTLB 未命中率"]
    F -->|"只有 THP"| H["查 vmstat 的 fault 与 collapse 成败"]
    F -->|"都没有"| I["查 PR_SET_THP_DISABLE、对齐与 madvise 标记"]
    H --> J["查 buddyinfo 与 compact_stall 判断碎片与抖动"]
    G --> K["确认收益后固化配置并纳入监控"]
```

如上图所示，大页的观测顺序应当从全局配置走到池里真实用量，再走到进程级映射，最后才回到 `perf` 验证收益，跳过中间任何一步都容易把「参数生效」误当成「机制生效」。

把常见的配置失误收拢一下，最常见的是参数生效了但机制没接入，`vm.nr_hugepages` 调到几千、`HugePages_Total` 与 `HugePages_Free` 都很好看，应用却不用 `MAP_HUGETLB`、不走 hugetlbfs、不开 `large_pages`，就不会从池里取页。**大页配置最常见的错误，是内核把页准备好了，应用却从来没有从池里取过一页。**

第二类是 surplus 掩盖了预留不足，平时 `Surp` 为正、应用跑得好好的，运维就以为预留充足，等到一次内存紧张叠加一次申请高峰，surplus 页也拿不到，业务看到的是启动失败；判断方法仍然是 `Total - Surp` 是否覆盖峰值需求。

第三类是 `always` 的毛刺找不到凶手，抖动不会出现在应用日志里，也不会出现在系统日志里，只出现在延迟曲线上，典型排查路径是先怀疑 GC，再怀疑锁，再怀疑 IO，最后才想到内存，可用的判据是 `compact_stall` 的增量与延迟尖刺的时间对齐。

第四类是 JVM 两套参数混用，同时写了 `-XX:+UseTransparentHugePages` 与 `-XX:LargePageSizeInBytes=2m`，后者只对显式大页生效，在 THP 路线上不报错也不生效，参数表看起来却很完整；反过来只写 `-XX:+UseLargePages` 却没预留池，JVM 启动时也可能拿不到页。

第五类是在容器里改宿主开关，容器内的 `/sys/kernel/mm/transparent_hugepage/enabled` 通常来自宿主的只读挂载，`echo` 可能返回成功却没有写入，可靠做法是能改宿主就改宿主并写进基础设施配置，改不了就在进程内用 `prctl(PR_SET_THP_DISABLE, 1)` 关掉自己。

第六类是把关掉 THP 当成已经有了大页，`enabled` 写成 `never` 之后 THP 确实没了，但显式大页一页都没有，大页池默认是 0，照着数据库文档只做第一步、漏掉第二步的机器，TLB 覆盖会安静地退回 6MB 量级，还有 `MADV_COLLAPSE` 这类绕过开关的入口需要一并检查。

那么，什么情况下不该用大页呢？工作集只有几十 MB 时，4KB 页也放得进 TLB 覆盖范围，大页只是把取整浪费引进来；分配模式细碎且生命周期短时，大页的分配与拆分成本都付在短命对象上；swap 压力大或者内存极度紧张时，THP 的整页换出与拆分、`always` 的紧缩与直接回收反而会把内存压力转成延迟压力。

需要强调的是，大页不是所有性能问题的通用解，工作集小于 TLB 覆盖范围、访问模式随机且粒度细碎、系统长期处于内存压力之下，这三种情况下大页带来的取整浪费、拆分抖动与分配失败概率往往高于收益。

选型的判据最终落在三个可观测的量上，尾延迟预算有多紧、应用能不能改、进程会不会 `fork` 做快照，三者决定方向，参数调优只在方向确定之后才有意义；至于 mTHP 带来的 16KB 到 64KB 多档尺寸，它让「2MB 还是 4KB」的二选一多了一个中间项，但还没有改变「不确定性由谁承担」这个根本问题。

大页的讨论到这里可以先收一收，因为无论显式大页还是透明大页，它们最终都要从同一台机器的内存里拿页，而当这台机器上跑着成百上千个容器时，谁拿了多少、拿不到时会怎样，就轮到 cgroup 内存子系统来回答了。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux 大页内存的地址翻译收益、两套实现机制以及它们在碎片、拆分、写时复制与去重场景下的工程边界。

回顾整条主线，我们先从一次访存的地址翻译出发，算清了四级页表遍历的成本与 2MB 大页把 TLB 覆盖范围放大 512 倍的算术，也看到了内部碎片、order-9 分配难度与局部拆分成本为什么阻止我们取消 4KB 页；接着我们把显式大页与透明大页拆开，走完了页池预留、hugetlbfs、surplus、缺页路径、khugepaged、mTHP 与五档 defrag 的完整机制；随后我们沿着 `MADV_DONTNEED`、fork 的写时复制与 KSM 去重，看到了应用行为如何把刚合并好的大页拆回去，也看到了 order-9 连续块如何在长期运行的机器上变成稀缺资源；最后我们落到 `/proc/meminfo`、`smaps_rollup`、`vmstat` 与 `perf` 的观测口径，以及 MySQL、JVM、Redis 三类技术栈的配置边界。

**大页买到的从来不是免费的带宽，而是地址翻译的摊销，确定性来自预分配与容量规划，弹性来自内核替你承担不确定性。** 理解了这一点，你在面对一台具体机器与一个具体应用时，才会先问工作集、尾延迟、应用可改造性与是否 fork，而不是先问哪个开关看起来更先进；在下一篇文章中，我会把视角转向容器，看看 [[Linux/内存管理/08 CGroups 内存子系统：容器内存隔离的底层实现|CGroups 内存子系统]] 如何用一套层级账本决定每个容器能拿多少页、拿不到时又会发生什么。

## 参考资料

1. Linux Kernel Documentation, *HugeTLB Pages*: https://docs.kernel.org/admin-guide/mm/hugetlbpage.html
2. Linux Kernel Documentation, *Transparent Hugepage Support*: https://docs.kernel.org/admin-guide/mm/transhuge.html
3. Linux Kernel Source, `mm/huge_memory.c`、`mm/khugepaged.c`、`mm/hugetlb.c`、`fs/hugetlbfs/inode.c`: https://github.com/torvalds/linux
4. Linux Kernel Documentation, *Kernel Samepage Merging*: https://docs.kernel.org/admin-guide/mm/ksm.html
5. Intel Corporation, *Intel 64 and IA-32 Architectures Software Developer's Manual, Volume 3A: System Programming Guide*（分页与 TLB）: https://www.intel.com/content/www/us/en/developer/articles/technical/intel-sdm.html
6. Intel Corporation, *Intel 64 and IA-32 Architectures Optimization Reference Manual*（TLB 层级与页表遍历成本）: https://www.intel.com/content/www/us/en/developer/articles/technical/intel-sdm.html
7. Mel Gorman, *Understanding the Linux Virtual Memory Manager*, Chapter 3 "Physical Page Allocation" 与 Chapter 10 "Page Frame Reclamation", Prentice Hall, 2004.
8. Brendan Gregg, *Systems Performance: Enterprise and the Cloud*, 2nd Edition, Chapter 7 "Memory", Addison-Wesley, 2020.
