---
title: "09 conntrack——连接跟踪、NAT 与表满"
date: 2026-12-21
tags: [Linux, 网络, 内核, 云原生, 故障排查]
keywords: [conntrack, nf_conntrack, nf_conn, 连接跟踪, NAT, nf_nat, nf_conntrack_max, nf_conntrack_buckets, conntrack -S, notrack, kube-proxy, ALG]
aliases: [conntrack, 连接跟踪, conntrack 表满, conntrack table full, nf_conntrack, netfilter conntrack]
---

# 09 conntrack——连接跟踪、NAT 与表满

**摘要：**

在上一篇文章中，我们讲了 netfilter 的五个钩子与 `nat` 表只对首包生效的规律，也留下了一笔没有展开的账：为什么首包的地址转换能被记住、后续包和回程包凭什么直接改写，以及这笔账记满了会发生什么。今天这篇文章就沿着 [[Linux/网络转发与虚拟网络/08 netfilter 与 nftables——五个钩子点与它们挂的东西|netfilter 与 nftables]] 的结尾，正面拆开连接跟踪这个子系统。我会先说明它如何从无状态过滤的需求里诞生，沿着 `PRE_ROUTING` 与 `LOCAL_OUT` 的 −200、`POST_ROUTING` 与 `LOCAL_IN` 的确认点，看一条条目从临时到入表的生命周期；再拆开 `struct nf_conn`、两个方向的五元组、哈希桶与周期回收，理清七种防火墙状态与 TCP 状态机的区别、超时参数的设计取向；然后回到 NAT，看 `nf_nat` 如何依附 conntrack 完成改写与端口分配，以及在容器与 kube-proxy 场景里这些条目记在谁的账上；最后进入表满的路径，说明 `nf_conntrack_max`、桶数、抢先淘汰、日志限速与 `conntrack -S` 的读法，并给出关闭与放宽连接跟踪的边界。读完之后，你应当能够解释 UDP 为什么也会是 `ESTABLISHED`、`conntrack -F` 为什么危险，以及表满时被丢的到底是新连接还是别人的老连接。

## 一笔账的诞生：从无状态过滤到连接跟踪

上一篇文章里，`nat` 表只在连接首包遍历规则，后续包与回程包都按条目里记好的映射直接改写，这个结论把连接跟踪推到了台前，今天我们就从它为什么存在开始讲。

早期的包过滤设备只有无状态这一种做法，把报文自己的头部字段与一组规则逐条比对，命中就放行或丢弃，判定结果与这个报文之前发生过什么完全无关。

这种做法简单、可并行、不需要额外内存，代价是表达力有限，如果你想表达「允许我主动连出去的连接，其回程包也放进来」，无状态规则只能打开一个大口子，要么放行所有源端口大于 1023 的入向包，要么把两个方向都放开。

要让设备记住「这条连接的第一个包长什么样」，之后凡是反向的包都按那笔记录放行，就需要一个有状态过滤机制，而 netfilter 里承担记账职责的子系统就是连接跟踪，内核代码与 sysctl 前缀都叫 `nf_conntrack`。

连接跟踪本身不丢弃任何报文，它只做一件事：**给每一个它认为属于某条连接的报文找到或建立一笔账**，这笔账记着两个方向的五元组、状态位、到期时间、标记与若干计数，防火墙按这些信息判定，NAT 按这些信息改写。

这条定位决定了它和相邻子系统的关系：有状态防火墙需要它提供 `NEW`、`ESTABLISHED`、`RELATED` 这些状态，NAT 需要它保存「原来是什么、改成了什么」的映射，`conntrackd` 做双机热备时同步的也是这些条目，而监控里的新建与并发连接数大多来自这里。

从内核模块的划分看，连接跟踪与 NAT 是并列的两块，`CONFIG_NF_CONNTRACK` 负责记账，`CONFIG_NF_NAT` 负责在记账结果之上做地址与端口改写，两者可以分开编译，但只要你想用 NAT，就必然要开着连接跟踪，这不是实现上的巧合，而是语义上的必需。

一个出口网关上有成千上万条并发连接共享同一个公网地址，每个回程报文进来时只带五元组，没有任何字段标识它属于哪一次转换，除了五元组本身，于是 NAT 只能依赖一张表，首包经过时记下转换前后的对应关系，回程包到达时拿反向五元组去查这张表，查到就按记录反向改写。

也就是说，NAT 在实现上不是「一个函数」，而是「一个函数加一张表」，表由连接跟踪提供，函数由 `nf_nat` 模块在钩子上调用，理解了这一层，后面「改了 NAT 规则老连接不变」「删掉条目连接立刻断」这些现象都不再奇怪。

记账范围由钩子决定，`nf_conntrack` 在 `PRE_ROUTING` 与 `LOCAL_OUT` 注册优先级为 `NF_IP_PRI_CONNTRACK`（−200）的钩子，分别对应 `net/netfilter/nf_conntrack_proto.c` 里的 `ipv4_conntrack_in()` 与 `ipv4_conntrack_local()`，报文在这里查表或建条目。

条目建出来时并没有立刻进入全局哈希表，它先挂在 `skb->_nfct` 上跟着报文走，连接跟踪只在 `POST_ROUTING` 与 `LOCAL_IN` 的 `NF_IP_PRI_CONNTRACK_CONFIRM`（`INT_MAX`）处调用 `nf_conntrack_confirm()` 把它确认并入表。

这个顺序带来一个非常重要的观测结论：**首包如果在确认之前被 `filter` 表丢弃，条目根本不会出现在哈希表里**，`conntrack -L` 查不到任何痕迹，用 `-m conntrack --ctstate NEW -j DROP` 拒绝的连接事后也找不到，这正是很多人误以为「连接跟踪没有工作」的原因。

确认之前的条目挂在报文上，引用计数由报文持有；确认之后哈希表持有引用，报文释放后引用计数回落，如果这条连接还是某条期望连接的 `master`，它还会再多一份引用，`conntrack -L` 行尾的 `use=` 就是这份计数的外在表现。

确认动作由 `IPS_CONFIRMED` 位标记，只有确认过的条目才会被 `conntrack -L`、`conntrack -D` 与 `conntrack -E` 看到，**`conntrack -L` 只展示已经确认的条目，未确认的临时条目只活在当前报文上**。

连接跟踪的钩子并不是无条件常驻的，`nf_ct_netns_get()` 按协议族与命名空间做引用计数，只有当 `nat` 表、`-m conntrack`、nftables 的 `ct` 或 helper 这类使用者请求时，对应的钩子才真正挂上去；启动参数 `nf_conntrack.enable_hooks` 可以让它无条件启用，而模块是否加载与钩子是否启用是两件事。

这解释了一类现场：一台只做三层转发的机器，`lsmod` 里能看到 `nf_conntrack`，但 `nf_conntrack_count` 长期为零；一旦有人在上面加了 nftables 的 `ct` 规则或者起了容器网络组件，钩子被拉起，条目数就开始跟着流量增长。

`raw` 表的 `NOTRACK` 动作最终也是通过 `skb->_nfct` 表达的，它把报文标记成 `IP_CT_UNTRACKED` 并把连接跟踪状态置成 `UNTRACKED`，此后 `nf_conntrack_in()` 看到这个标记就直接放行，不再查表也不再建条目，所以 `NOTRACK` 必须挂在连接跟踪钩子之前，位置错了就只剩一个不起作用的标记。

确认阶段还有一处竞态值得知道，两个几乎同时到达的首包可能都建出了自己的临时条目，但哈希表里同一个五元组只允许一个赢家，后到的确认会调用 `nf_ct_resolve_clash()` 尝试把报文改挂到已经入表的条目上，实在化解不了才计入 `insert_failed` 并把报文丢弃，这就是高并发建连时 `insert_failed` 偶发增长的来源之一。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    A["报文到达<br/>PRE_ROUTING 或 LOCAL_OUT"] --> B["连接跟踪 -200<br/>nf_conntrack_in 查表"]
    B -->|"命中"| C["取已有条目<br/>计算 ctinfo"]
    B -->|"未命中且允许跟踪"| D["新建临时条目<br/>挂到 skb->_nfct，判 NEW"]
    C --> E["nat、filter 等后续钩子"]
    D --> E
    E -->|"被 DROP 或丢弃"| F["条目销毁<br/>从未进入哈希表"]
    E -->|"放行到 POST_ROUTING 或 LOCAL_IN"| G["确认点 INT_MAX<br/>nf_conntrack_confirm"]
    G -->|"插入成功"| H["哈希表可见<br/>conntrack -L 可查"]
    G -->|"与已有条目冲突"| I["insert_failed 计数<br/>报文被丢"]
    H --> J["后续包快速命中<br/>刷新超时"]
    J --> K["超时或被淘汰后销毁<br/>conntrack -E 可见事件"]

    classDef temp fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef hash fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2
    class D,F,G,I temp
    class H,J,K hash
```

如上图所示，一条连接的生命分两段，确认前它只属于当前报文，确认后才成为全机可见的条目，图中被丢弃的分支解释了为什么有些失败连接在表里查不到，冲突分支则对应 NAT 并发场景里常见的 `insert_failed` 计数器。

本机发出的报文也有一次确认机会，只是确认点从 `POST_ROUTING` 换成了 `LOCAL_IN`，因为发往本机的包不会再经过 `POST_ROUTING`，内核必须在这条路径的最后一站给出同样的入表动作。

确认完成后，`conntrack -E` 会通过 ctnetlink 收到新建、更新、销毁事件，很多监控系统与 `conntrackd` 就是靠这条事件流跟踪条目变化；不过事件订阅需要打开 `nf_conntrack_events`，它默认是 `auto`，只有真的有人监听 ctnetlink 时才分配事件扩展。

## 一条连接在内存里长什么样

理解了条目什么时候可见，接下来把条目本身翻出来看，内核里它对应 `struct nf_conn`，定义在 `include/net/netfilter/nf_conntrack.h` 中，字段比排障时用到的多，先抓住几组关键的即可。

```c
/* include/net/netfilter/nf_conntrack.h，大幅简化示意 */
struct nf_conn {
    struct nf_conntrack ct_general;      /* use 引用计数 */
    spinlock_t          lock;
    u32                 timeout;         /* jiffies32 到期时刻 */
    struct nf_conntrack_zone zone;       /* 连接跟踪区域 */
    struct nf_conntrack_tuple_hash tuplehash[IP_CT_DIR_MAX]; /* 原向与反向 */
    unsigned long       status;          /* IPS_* 状态位图 */
    possible_net_t      ct_net;          /* 所属网络命名空间 */
    struct nf_conn     *master;          /* 期望连接的来源条目 */
    u32                 mark;            /* 连接标记 */
    struct nf_ct_ext   *ext;             /* helper、计数、时间戳等扩展 */
    union nf_conntrack_proto proto;      /* 协议私有状态 */
};
```

第一组是引用计数 `ct_general`，它的 `use` 表示有多少地方在引用这条记录，哈希表占一份，每个还挂在这条连接上的 `sk_buff` 各占一份，如果这条连接是某条期望连接的 `master` 还要再加一份，`conntrack -L` 输出结尾的 `use=` 就是它。

第二组是两个方向的元组 `tuplehash[IP_CT_DIR_MAX]`，数组长度是 2，下标分别是 `IP_CT_DIR_ORIGINAL` 与 `IP_CT_DIR_REPLY`，每个元素不只是一个五元组，还带一个 `hlist_nulls_node` 链表节点，因为同一条连接要同时挂在原始方向与反向方向两条哈希链上。

`struct nf_conntrack_tuple` 里的核心字段是三层地址 `src.u3` 与 `dst.u3`、四层协议号 `dst.protonum`、四层端口 `src.u.all` 与 `dst.u.all`，再加上 `src.l3num` 与方向 `dst.dir`，这些字段合起来就是排障时说的五元组加上协议族。

第三组是状态与超时，`status` 是一个位图，源码注释写得很直白：见过双向流量没有；里面有 `IPS_SEEN_REPLY`、`IPS_ASSURED`、`IPS_CONFIRMED`、`IPS_SRC_NAT`、`IPS_DST_NAT`、`IPS_DYING`、`IPS_HELPER`、`IPS_OFFLOAD` 等位，防火墙看到的七种状态就是由 `ctinfo` 与这些位算出来的，而不是协议栈里的 TCP 状态。

`timeout` 是一个 32 位的到期时刻，按 jiffies 记录，读到它时内核换算成「还剩多少秒」打印出来，所以 `conntrack -L` 里的第二个数字是倒计时，不是连接已经存活了多久，两次采样相减没有意义，要看的是它是否在接近满值。

第四组与 NAT 和辅助模块有关，`mark` 是连接标记，规则可以读写，常用来做策略路由或分流；`master` 指向期望连接的来源条目；`ext` 指向一块按需挂载的扩展内存，`nf_conntrack_acct` 打开后流量计数挂在这里，`nf_conntrack_timestamp` 打开后时间戳也挂在这里；`proto` 是协议相关的联合体，TCP 的序列号窗口与状态机状态存在其中。

`zone` 是零阶排障最容易忽略的字段，它允许同一个五元组在不同的逻辑区域里被分别跟踪，nftables 的 `ct zone` 或由 VRF 等场景设置的 zone 会让查找带上 `zoneid`，同一个五元组在不同 zone 下是两条互不干扰的条目。

两个方向的元组是整个设计里最要紧的一处，原始方向的元组记录的是「改写之前的样子」，反向方向的元组记录的是「改写之后的样子」，两者的差异就是这次转换，看一条 `SNAT` 的条目就能明白：原始方向是内网地址到公网对端，反向方向是公网对端到转换后的公网地址。

回程报文带着后者的五元组进来，命中反向方向节点后，内核按原始方向存的那份元组把目的地址改回内网地址，转换完成；如果没有反向元组，每次都要把五元组翻转过来重新构造再查，或者额外维护索引，代价都更高。

这个设计还带来一个容量上的后果：**一条连接在哈希表里占两个位置**，原始方向与反向方向各挂一个节点，所以 `nf_conntrack_max` 的默认值才和桶数相等而不是两倍，为的是让满载时平均链长为 2 而不是 1，调参数时忽略这一点，链长就会被推到十几。

哈希表本身是一个全局共享的数组 `nf_conntrack_hash`，长度由 `nf_conntrack_htable_size` 决定，查找时把五元组、协议与 zone 交给 `hash_conntrack_raw()`，用 siphash 算出哈希值后映射到桶号，再沿 `hlist_nulls` 链表逐个比较元组。

源码里哈希键还混入了两样东西，一是 `zoneid`，二是 `net_hash_mix(net)`，后者把网络命名空间编进哈希值，所以不同命名空间里的同名五元组会落进不同桶，虽然它们共用同一张全局哈希表，条目上仍然带着 `ct_net` 归属，计数也按命名空间各自维护。

**哈希表是全局共享的，命名空间隔离靠的是哈希键里的 `net_hash_mix` 与条目上的 `ct_net`**，这也是为什么 `nf_conntrack_max` 与 `nf_conntrack_buckets` 这类容量参数是全局的，而 `nf_conntrack_count` 在每个命名空间里看到的数字可以不同。

桶里用 `hlist_nulls` 而不是普通 `hlist`，是为了让 RCU 读者在无锁遍历时能通过空指针的特殊编码判断链表是否被换过，避免在并发删除与查找交错时死循环；如果查找期间哈希表发生重建或者链表在遍历中被修改，查找会从头再来一次，并给 `search_restart` 计数器加一。

哈希表大小默认按物理内存估算，内核文档给出的口径是把总内存除以 16384 得到桶数，并夹在 1024 到 262144 之间；较新的内核允许在初始网络命名空间里通过 `nf_conntrack_buckets` 在线重建哈希表，但重建只是重新分配与搬迁节点，不会顺手按比例调大 `nf_conntrack_max`。

条目的正常回收靠超时，内核用延迟工作项 `conntrack_gc_work` 执行 `gc_worker()`，按桶增量扫描，发现已经过期的条目就调用 `nf_ct_gc_expired()` 摘除；报文经过时则通过 `nf_ct_refresh_acct()` 把到期时刻刷回协议对应的超时值，所以活跃连接的倒计时看起来总是接近满值。

查找路径由 `nf_conntrack_find_get()` 完成，它用 `read_seqcount_begin()` 读取哈希表代数，找到候选后再用 `nf_ct_tuple_equal()` 与 zone、命名空间逐项比较，如果遍历期间哈希表被重建或者节点被摘走，读到的序号会变化，查找就带 `search_restart` 从头重试。

`mark` 与报文上的 `skb->mark` 不是同一份数据，连接标记跟着连接走，可以在规则里用 `ct mark` 读取并参与策略路由，而 `skb->mark` 只属于当前报文；两者经常被一起使用，例如在第一条连接上打上连接标记，后续包用连接标记还原报文标记，实现按连接而不是按包分流。

zone 的存在让同一台机器可以同时承载多套独立的连接视图，常见于需要重叠地址空间的租户网络或 VRF 场景；如果两个方向的包带了不同的 zone，查找就会落空并可能被判成 `INVALID`，所以改 zone 配置时要把双向流量一起核对。

把结构、哈希与回收放在一张图上，条目的两条哈希链与生命周期就很直观了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    CT["struct nf_conn<br/>status、timeout、mark、zone"] --> O["tuplehash[ORIGINAL]<br/>原始五元组"]
    CT --> R["tuplehash[REPLY]<br/>反向五元组，可能已被 NAT 改写"]
    O --> HB1["nf_conntrack_hash 桶 A<br/>hlist_nulls 链表"]
    R --> HB2["nf_conntrack_hash 桶 B<br/>hlist_nulls 链表"]
    P["报文五元组 + zone + net_hash_mix"] --> H["hash_conntrack_raw<br/>siphash"]
    H --> HB1
    H --> HB2
    GC["conntrack_gc_work<br/>gc_worker 增量扫桶"] -->|"到期 nf_ct_gc_expired"| CT
    PKT["报文命中 nf_ct_refresh_acct"] -->|"刷新 timeout"| CT

    classDef obj fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef hash fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef aux fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    class CT,O,R obj
    class HB1,HB2 hash
    class P,H,GC,PKT aux
```

如上图所示，一条连接以两个节点同时出现在两个桶里，查找从哈希值映射的桶开始，回收则按桶扫描过期条目，这也是为什么表容量与桶数需要一起规划，而不是只把其中一个数字拉大。

结构看完，再读一行真实输出就顺了，下面是一条 `SNAT` 之后的 TCP 连接，来自 `/proc/net/nf_conntrack`，`conntrack -L -o extended` 打印的是同一套字段。

```text
ipv4     2 tcp      6 431997 ESTABLISHED src=192.168.10.24 dst=203.0.113.9 sport=51234 dport=443 src=203.0.113.9 dst=198.51.100.7 sport=443 dport=62017 [ASSURED] mark=0 use=1
```

这一行从左到右依次是协议族名 `ipv4`、三层协议号 2、四层协议名 `tcp`、四层协议号 6、距离过期的剩余秒数 431997、TCP 跟踪器的状态 `ESTABLISHED`、原始方向五元组、反向方向五元组、`[ASSURED]` 标记、`mark=0` 与 `use=1`。

原始方向里源地址是内网 `192.168.10.24:51234`，反向方向里目的地址已经变成转换后的 `198.51.100.7:62017`，这就是 `SNAT` 留下的痕迹；如果这条连接只做过 DNAT，则差异会出现在目的地址上，如果两个方向都做过转换，两处都会不同。

`[ASSURED]` 表示这条连接已经「验明正身」，不会被表满时的抢先淘汰挑中，没有这个标记时可能出现 `[UNREPLIED]`；源码里的插入位置不同，`[UNREPLIED]` 打在原始元组之后、反向元组之前，`[ASSURED]` 打在反向元组之后、`mark=` 之前。

`[UNREPLIED]` 的含义是这条连接只见过原始方向的报文，还没有见过回程，它往往出现在半开连接、SYN 扫描或者丢包导致单向无应答的流量上；不要把它当成异常本身，要结合业务判断它只是正常的单向请求，还是回程被路由或防火墙挡住了。

打开 `nf_conntrack_acct` 之后每个方向还会多出 `packets=` 与 `bytes=` 两组计数，打开 `nf_conntrack_timestamp` 之后会多出 `delta-time=`，带 zone 的条目还会多出 `zone=`，这些字段会改变行内位置，写解析脚本时不要按下标取列，而要按 `src=`、`dst=`、`sport=` 这类键去匹配。

这里还有一个高频误读：第 6 段那个 `ESTABLISHED` 是 TCP 跟踪器维护的状态机状态，取值来自 `NONE`、`SYN_SENT`、`SYN_RECV`、`ESTABLISHED`、`FIN_WAIT`、`CLOSE_WAIT`、`LAST_ACK`、`TIME_WAIT`、`CLOSE` 这一组，而防火墙规则匹配用的 `ct state` 是另一套由 `ctinfo` 与状态位算出来的名字，同一个单词在同一个输出里出现两次，含义并不相同。

## 七种状态、TCP 状态机与超时

防火墙规则里能写的 `ct state` 取值有七种，分别是 `NEW`、`ESTABLISHED`、`RELATED`、`INVALID`、`UNTRACKED`，以及两个由 NAT 位推导出来的虚拟状态 `SNAT` 与 `DNAT`，它们与 TCP 状态机共享 `ESTABLISHED` 这个单词，但来源完全不同。

内核源码里这段判定短得可以背下来，报文命中已有条目后，如果命中的是反向方向的哈希节点，直接判成 `IP_CT_ESTABLISHED_REPLY` 并去置 `IPS_SEEN_REPLY`；如果命中的是原始方向节点，就看 `status` 位图，有 `IPS_SEEN_REPLY` 位就是 `ESTABLISHED`，有 `IPS_EXPECTED` 位就是 `RELATED`，两者都没有就是 `NEW`。

`NEW` 只覆盖原始方向的首包，不能出现在反向方向；`ESTABLISHED` 覆盖已经见过双向流量的同一条连接的两个方向；`RELATED` 表示它开启了一条新连接，但这条新连接与某条已有连接有关，比如 FTP 数据连接或携带内层 IP 头的 ICMP 差错；`INVALID` 表示它不属于任何已知连接且不符合协议状态机；`UNTRACKED` 表示它在 `raw` 表里被显式跳过了跟踪。

这五个名字再加上 `SNAT` 与 `DNAT` 就是 iptables 与 nftables 里能匹配的七种状态，其中 `SNAT` 与 `DNAT` 不是状态机里的一步，而是从条目里 NAT 位与两个方向元组的差异推导出来的判定，只要匹配上 `SNAT` 就说明这条连接做过源地址转换。

把判定逻辑画成图，五种基础状态的来路就一目了然了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    A["报文进入 conntrack"] --> B{"raw 表里被 notrack 标记过"}
    B -->|"是"| C["UNTRACKED<br/>不建条目，后续 ct 规则全部失效"]
    B -->|"否"| D{"查哈希表命中"}
    D -->|"命中反向节点"| E["ESTABLISHED（反向）<br/>置 IPS_SEEN_REPLY"]
    D -->|"命中原始节点且已有 SEEN_REPLY"| F["ESTABLISHED"]
    D -->|"命中原始节点且 EXPECTED 已置"| G["RELATED"]
    D -->|"命中原始节点且两位都没有"| H["NEW"]
    D -->|"未命中"| I{"是否匹配期望模板或协议状态机允许新建"}
    I -->|"期望表模板匹配"| G
    I -->|"状态机判定异常"| J["INVALID<br/>交给规则集决定是否丢弃"]
    I -->|"合法首包"| K["建临时条目，判 NEW"]
    K --> L["确认后进入哈希表"]

    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef warn fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef aux fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    class E,F,G,H,K,L ok
    class C,J warn
    class A,B,D,I aux
```

如上图所示，状态的来源只有三处：命中反向节点时新置的 `IPS_SEEN_REPLY` 位、期望表给新条目预置的 `IPS_EXPECTED` 位，以及协议状态机对合法性的判定，图里最反直觉的两处是 `INVALID` 与 `UNTRACKED` 的下场。

`INVALID` 的报文在 conntrack 这一层并不会被直接丢弃，内核只是给它打上标记并把控制权交回规则集，真正丢弃它的是 `-m conntrack --ctstate INVALID -j DROP` 这类规则，这也解释了为什么 `conntrack -S` 里的 `invalid` 计数在涨却看不到对应丢包，因为丢不丢取决于规则集怎么写。

`UNTRACKED` 更极端，它连条目都不建，后续所有依赖状态的规则对它一律失效，包括 NAT；一个常见的错误配置是只给入向 DNS 流量加 `notrack`，结果出向应答查不到条目，`-m conntrack --ctstate ESTABLISHED -j ACCEPT` 匹配不上，被默认策略拦掉，表现为「查询发出去了但没有响应」。

现在来拆那句被引用最多的话：`ESTABLISHED` 不等于「TCP 三次握手完成」，它的准确含义是**见过双向的报文**，只要反方向来过一个包，这条连接在防火墙眼里就已经 `ESTABLISHED`。

两者的差别在 UDP 上最容易看出来，UDP 没有握手也没有状态机，按 TCP 的直觉它不可能处于 `ESTABLISHED`，但一个 UDP 报文从 A 发往 B 时条目是 `NEW`，B 返回一个 UDP 报文时内核在原始方向命中条目、发现当前是反向、置上 `IPS_SEEN_REPLY`，从此这条 UDP 连接在防火墙眼里就是 `ESTABLISHED`。

对 TCP 而言，`ESTABLISHED` 覆盖的范围比 TCP 状态机的 `ESTABLISHED` 宽得多：客户端发出 `SYN` 时条目是 `NEW`，服务端回 `SYN-ACK` 时内核看到反向报文，条目立刻变成 `ESTABLISHED`，而此刻客户端还处在 `SYN_SENT`、服务端还处在 `SYN_RECV`，握手并没有完成。

等到连接正常关闭，客户端进入 `TIME_WAIT`，只要 `TIME_WAIT` 期间还有包在表里，防火墙看到的仍然可以是 `ESTABLISHED`；所以把 `conntrack -L | grep ESTABLISHED` 当成「已建立成功的 TCP 连接数」在监控上经常对不上账，要判断握手是否完成应该看 TCP 层的计数器与状态，协议状态机的细节可以对照 [[Linux/网络协议栈与套接字/02 TCP、IP 协议栈内核实现——sk_buff、协议层与连接状态机|TCP/IP 协议栈实现]]。

`RELATED` 的判定靠的是期望机制，辅助模块分析某条连接的应用层载荷之后，往期望表里放一个模板，模板描述「接下来会有一条什么形状的连接」，等真正的新连接首包到达时，五元组与模板匹配，新条目就被置上 `IPS_EXPECTED` 位并判为 `RELATED`。

最典型的例子是 FTP 的主动与被动模式，控制连接走 21 端口，端口协商写在应用层载荷里，内核从载荷里读出「稍后会连这个地址的这个端口」，于是把数据连接认成 `RELATED`；没有这个机制，被动模式下客户端到服务端高位端口的连接在防火墙眼里就是一条来源不明的 `NEW` 连接，规则只能放行一大段端口。

另一个典型是 ICMP 差错报文，HTTP 请求超时的时候中间某台路由器回一个 ICMP 目的不可达，按五元组看它属于另一条独立的 ICMP 连接，但它携带了内层 IP 头，能对应到原来那条 TCP 连接，于是内核把它认作 `RELATED` 而不是 `NEW`，这样一条放行 `ESTABLISHED,RELATED` 的规则就能同时覆盖差错报文。

`INVALID` 的典型则集中在三类，第一类是「不在表里的非 SYN 包」，也就是没有任何条目的情况下突然来了一个 `ACK` 或者 `FIN`，常见于防火墙中间重启、NAT 设备状态丢失或链路上有设备做了连接劫持；第二类是状态机异常的包，例如序列号严重越窗的 `RST`、`SYN` 与 `ACK` 组合非法的包；第三类是校验和错误的包，前提是 `nf_conntrack_checksum` 为开启状态，这是默认值。

这里必须提 `nf_conntrack_tcp_loose`，它的默认值是 1，含义是「收留已经建立的连接」，设为 1 时一个不在表里的非 SYN 包不会直接判 `INVALID`，内核会为它新建条目并按中途接管处理，状态进入 `ESTABLISHED`；设为 0 时同样的包就是 `INVALID`，这个开关是「防火墙重启后已有长连接是否还能继续」的分水岭。

源码对中途接管的处理很谨慎，它会从当前报文里恢复序列号窗口，把 `SACK` 与宽松窗口检查打开，并让条目按照未确认连接的较短超时运行，避免一条没人管的旧连接用 `established` 的五天超时长期占着表，调这个参数之前要先想清楚自己的连接会不会经过设备重启。

超时参数决定了一条条目在没有任何报文经过时还能活多久，它们都在 `/proc/sys/net/netfilter/` 下，默认值长期稳定，可以从内核文档的 `nf_conntrack-sysctl` 一节逐条核对，下面列出排障时最常打交道的几个。

| sysctl 键 | 默认值 | 管的对象 |
| :--- | ---: | :--- |
| `nf_conntrack_tcp_timeout_established` | 432000 秒（5 天） | 双向已通且稳定的连接 |
| `nf_conntrack_tcp_timeout_time_wait` | 120 秒 | 关闭过程中停在 `TIME_WAIT` 的条目 |
| `nf_conntrack_tcp_timeout_close` | 10 秒 | 已双向关闭的连接 |
| `nf_conntrack_tcp_timeout_close_wait` | 60 秒 | 本端已发 `FIN`、对端未关 |
| `nf_conntrack_tcp_timeout_fin_wait` | 120 秒 | 关闭握手中段 |
| `nf_conntrack_tcp_timeout_syn_sent` | 120 秒 | 只发了 `SYN` 的连接 |
| `nf_conntrack_tcp_timeout_syn_recv` | 60 秒 | 收到 `SYN` 未完成握手 |
| `nf_conntrack_tcp_timeout_unacknowledged` | 300 秒 | 未确认的数据或接管条目 |
| `nf_conntrack_udp_timeout` | 30 秒 | 未见回程的 UDP 流 |
| `nf_conntrack_udp_timeout_stream` | 120 秒 | 已见双向的 UDP 流 |
| `nf_conntrack_icmp_timeout` | 30 秒 | ICMP 条目 |
| `nf_conntrack_generic_timeout` | 600 秒 | 协议无关的兜底超时 |

把表竖着读一遍会发现一个明确的设计取向，进入稳定状态的超时都很长，`established` 是五天；握手与关闭的中间态都很短，从十秒到两分钟，意图是把表容量优先留给真正在传数据的连接。

五天这个数字常被误以为单位写错了，它的真实含义是「一条已确认双向通行的连接，五天没有报文经过才会被回收」，正常业务里 TCP 自己会用保活、重传或应用层心跳刷新它，这道超时防的是「两端都消失但没人通知中间设备」的僵尸连接。

除了状态与超时，TCP 跟踪器还有两个重传相关的旋钮，`nf_conntrack_tcp_max_retrans` 默认是 3，表示连续多少次没有收到可接受 ACK 的重传之后切换成更短的超时，`nf_conntrack_tcp_timeout_max_retrans` 默认是 300 秒；它们的目的是让已经明显失去对端响应的连接尽快让出表位，而不是陪着应用层重试到天荒地老。

需要把 `conntrack -L` 里打印的 TCP 状态与 `ct state` 分开看，前者来自 `nf_conntrack_proto_tcp.c` 里的状态机，会在 `SYN_SENT`、`SYN_RECV`、`ESTABLISHED`、`FIN_WAIT`、`CLOSE_WAIT`、`LAST_ACK`、`TIME_WAIT`、`CLOSE` 之间迁移；后者是防火墙视角的连接状态，只关心有没有见过双向流量、是不是期望连接、有没有做过 NAT。

一个具体的对照是，客户端发出 `SYN` 之后，TCP 跟踪器状态是 `SYN_SENT`，防火墙看到 `ct state` 是 `NEW`；服务端回 `SYN-ACK` 之后，防火墙立刻看到 `ESTABLISHED`，而 TCP 跟踪器状态在两个方向上分别是 `SYN_RECV` 与 `SYN_SENT`，等到握手完成才迁到 `ESTABLISHED`，两套状态的时间差就是防火墙「过早认为连接已建立」的来源。

最后补充一个容易忽略的位，`IPS_FIXED_TIMEOUT` 一旦被设置，`nf_ct_refresh_acct()` 就不会再去刷新该条目的到期时间，典型场景是 NAT 冲突里落败的条目会被同时置上 `IPS_FIXED_TIMEOUT` 与 `IPS_NAT_CLASH`，用一个很短的固定超时让它尽快过期，避免冲突条目长期占表。

问题出在这一道兜底被当成主超时用，中间设备的会话表通常只有几十分钟空闲超时，一条连接经过网关后又经过一台空闲超时为三十分钟的设备，三十分钟后那台设备默默把会话删了，网关上的条目还挂着五天，客户端再发包时网关按旧记录转发，中间设备却已经不认识它，报文被丢。

排查的关键是理解两台设备的超时不一致，而不是把网关的超时也调短，因为调短会出现反向故障：连接被网关提前清掉，回程包查不到条目变成 `INVALID`；正确的做法是让超时与业务的心跳间隔匹配，应用的保活间隔应当小于路径上最短的那个空闲超时。

超时与表满时的淘汰也不是一回事，超时决定一条条目正常情况下能活多久，淘汰决定表满时谁先被牺牲，前者是可预期行为，后者是应急的、按哈希位置就近找的；`IPS_ASSURED` 是两者的连接点，内核在看到合法 ACK、确认连接正常推进之后置上它，此后该条目不会被抢先淘汰挑中。

## NAT 为什么离不开 conntrack

理解了状态与超时，再回到 NAT 就顺理成章了，NAT 的难点从来不是「把头部里的地址改掉」这个函数，而是「回程报文怎么知道该改回什么」这个问题，解决办法就是连接跟踪条目里的两条元组。

设想一台做出口网关的机器，内网 `192.168.10.0/24` 的默认路由指向它，它的公网地址是 `198.51.100.7`，出网规则写的是 `iptables -t nat -A POSTROUTING -s 192.168.10.0/24 -o eth0 -j MASQUERADE`，内网主机 `192.168.10.24` 上的进程向 `203.0.113.9` 的 443 端口发起 TCP 连接。

第一步，`SYN` 到达网关，在 `PRE_ROUTING` 的 −200 处进入连接跟踪，此时表里没有对应条目，内核新建临时条目，原始元组是 `192.168.10.24:51234` 到 `203.0.113.9:443`，反向元组暂定为对调的 `203.0.113.9:443` 到 `192.168.10.24:51234`，判定为 `NEW`。

第二步，报文继续前进，路由判定确认要转发，`filter` 表的 `FORWARD` 链按 `NEW` 放行或拒绝；如果放行道通过了，报文走到 `POST_ROUTING` 之前的 `nat` 表 `POSTROUTING` 链，这是整条连接上唯一一次完整遍历 NAT 表的机会。

`MASQUERADE` 命中之后，`nf_nat_setup_info()` 要挑一个可用的源端口，它把原始元组的源地址改成 `198.51.100.7`、源端口改成某个分配到的端口，例如 `62017`，再把反向元组更新为 `203.0.113.9:443` 到 `198.51.100.7:62017`。

源端口的选择不是随便挑的，`net/netfilter/nf_nat_core.c` 里的 `nf_nat_used_tuple_harder()` 会检查候选元组是否已经被别的连接占用，被占用就换下一个，直到找到空闲的或者耗尽可选范围；如果遇到并发冲突，还有 `IPS_NAT_CLASH` 这样的状态位用于标记「插入时与已有条目冲突」的条目，救不回来就丢弃并计入 `insert_failed`。

第三步，`nf_nat_setup_info()` 在条目的 `status` 位图上置 `IPS_SRC_NAT` 与 `IPS_SRC_NAT_DONE`，前者表示这条连接的原始方向需要源地址转换，后者表示转换信息已经算完，后续报文不要再走一遍 NAT 规则。

第四步，报文到达 `POST_ROUTING` 末尾的 `INT_MAX` 确认点，条目被插入哈希表，从此外部可见；这个顺序决定了「NAT 与 conntrack 必须一起确认」，因为如果条目先可见而 NAT 尚未算完，另一个并发报文可能查到一条没有转换记录的条目，直接按原地址发出去。

第五步，`203.0.113.9` 的应答回到网关，五元组是 `203.0.113.9:443` 到 `198.51.100.7:62017`，它与条目里的反向元组完全一致，所以查找命中，内核判定为反向方向报文，置上 `IPS_SEEN_REPLY`，同时按原始方向的元组把目的地址与端口改回 `192.168.10.24:51234`，转发进内网。

`nf_nat_setup_info()` 在 `nf_nat_core.c` 里还负责维护一条按原始源地址索引的 `nat_bysource` 哈希链，用来在端口分配时快速判断某个映射是否已被占用；同时它会为没有命中任何 NAT 规则的方向调用 `nf_nat_alloc_null_binding()`，给条目补上一个「原样映射」的绑定，这样后续报文就不必反复进入规则遍历。

NAT 钩子本身在 `nf_nat_core.c` 里由 `nf_nat_inet_fn()` 实现，它根据 `state->hook` 决定是做源改写还是目的改写，再根据 `ctinfo` 判断这是首包还是已建立连接；目的改写的钩子挂在 `PREROUTING`、`INPUT`、`OUTPUT` 的 `NAT_DST` 优先级，源改写的钩子挂在 `POSTROUTING` 的 `NAT_SRC` 优先级，这与上一篇文章里那张优先级表严格对应。

当 helper 要改写应用层载荷里的地址时，载荷长度变化会让 TCP 序列号跟着偏移，内核会用 `IPS_SEQ_ADJUST` 位与 `nf_ct_seq_adjust()` 对后续报文的序列号做校正，否则连接会在 NAT 之后出现莫名其妙的丢包或重传；这也是为什么带载荷改写的 ALG 风险更高，排查时要同时看 helper 与序列号调整两条路径。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph FIRST["连接的首包"]
        F1["PRE_ROUTING 查表未命中"] --> F2["建临时条目，判 NEW"]
        F2 --> F3["FORWARD 按新状态过滤"]
        F3 --> F4["nat POSTROUTING 命中规则"]
        F4 --> F5["分配源端口，改写元组<br/>置 SRC_NAT 与 SRC_NAT_DONE"]
        F5 --> F6["确认并插入哈希表"]
        F6 --> F7["报文带转换后的地址发出"]
    end
    subgraph REPLY["回程包"]
        R1["PRE_ROUTING 按反向元组命中"] --> R2["判 ESTABLISHED 反向<br/>置 SEEN_REPLY"]
        R2 --> R3["按原始元组反向改写<br/>改回内网地址与端口"]
        R3 --> R4["转发进内网"]
    end
    subgraph REST["同一连接的后继包"]
        S1["PRE_ROUTING 查表命中"] --> S2["读到 SRC_NAT 位与已算好的元组"]
        S2 --> S3["直接改写，nat 表不参与"]
        S3 --> S4["报文发出"]
    end
    F6 -.->|"转换记录留在条目里"| S1
    F6 -.->|"反向五元组已被改写"| R1

    classDef first fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef reply fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef rest fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    class F1,F2,F3,F4,F5,F6,F7 first
    class R1,R2,R3,R4 reply
    class S1,S2,S3,S4 rest
```

如上图所示，首包完成了「查规则、算映射、写条目、确认入表」四件事，回程包与后继包都只做查表与按记录改写，图中那条从确认点指向回程包的虚线就是 NAT 能成立的真正原因。

沿着这条路径，两个常被混淆的操作可以分清：删掉 NAT 规则影响的是将来的首包，已经建立的连接其转换信息已经写在条目里，`IPS_SRC_NAT_DONE` 也已置位，后继报文根本不会再走 `nat` 表，所以规则删了并不影响已建立的连接。

反过来，删掉连接跟踪条目影响的是这条连接本身，条目没了，回程包到达时查不到，原始方向的内网主机再发包时也查不到，两端都认为连接还在，中间却已经失去了转换依据；TCP 层面表现为大量重传最终超时断开，如果 `nf_conntrack_tcp_loose` 为 1，后续的非 SYN 包会被收养成新条目，但新条目没有原来的转换记录，会重新走一遍 NAT 并很可能分配到一个不同的源端口。

```bash
# 先用同样的过滤条件看一遍，确认命中的范围
$ conntrack -L -p tcp --orig-port-dst 443 -s 192.168.10.24

# 确认无误后再删除同一组条件对应的条目
$ conntrack -D -p tcp --orig-port-dst 443 -s 192.168.10.24

# 清空整张表，等于断掉本机所有被跟踪的连接
$ conntrack -F
```

这组命令里 `conntrack -D` 只删除匹配的条目，`conntrack -F` 清空整张表，两者的区别是选择集的大小，不是删除行为本身，删除对每一条命中的条目都是立即生效、不可撤销的，而且没有 dry-run；先 `-L` 再 `-D` 是这个工具最重要的使用纪律。

第三条命令的风险必须说透，在一台承担转发或 NAT 的机器上执行 `conntrack -F`，影响面不是当前 SSH 会话，而是所有经过这台机器的连接；执行者往往通过 SSH 连进来，一旦那次会话本身被跟踪在表里，命令执行后会话可能立即断开，甚至拿不到执行结果，而故障范围已经扩大到全网。

还有一类误用是把删除条目当成重置服务端连接的手段，用来踢掉卡住的会话，真正的问题往往在服务端，条目被删之后服务端仍有旧连接，客户端重新发起会被当成新连接落在已有会话上，反而更容易出现端口复用冲突与 `INVALID` 报文。

NAT 的可选源端口范围也不是无限的，同一个目标地址、同一个协议下的可用端口有上限，内核还会保留一段端口不用作转换，具体范围由 `nf_nat` 的端口分配逻辑决定，以对应内核版本文档为准；当并发连接数逼近上限，`nf_nat` 找不到空闲端口，报文被丢弃，表现为建连失败却没有规则拒绝的日志。

这解释了 NAT 出口汇聚场景里的一个问题：一大批内网主机通过同一个公网地址访问同一个外部服务，可并发连接数会被单个 IP 的端口空间限制住，它不是 `nf_conntrack_max` 不够的问题，调大 max 没有用，出路是增加公网地址、扩大端口范围，或者把连接复用到更少的后端。

helper 与载荷里的地址是另一类需要单独交代的边界，FTP、SIP、H.323 这类协议的地址与端口写在应用层载荷里，而且协议自己会协商出一条新的连接，NAT 只改 IP 头与传输层头，改不到载荷，于是这类协议在没有辅助模块时会失效。

连接跟踪辅助模块的作用就在这里，它挂在某条控制连接上，解析载荷，得到「接下来会有一条什么连接」的描述，往期望表里放一个模板，等那条连接真的来了，把它认成 `RELATED` 并交给 NAT 一并处理。

helper 带来的问题比它解决的问题更出名，它要在内核里解析应用层协议，等于把解析器的漏洞面暴露给所有经过的流量；自动分配机制还会按端口猜协议，攻击者只要伪造 21 端口的流量，就能让内核去解析任意载荷，因此内核的态度在十几年里逐步收紧。

2012 年内核引入开关允许关闭自动分配，2016 年的 4.7 内核把默认值改成关闭，2022 年的 6.1 内核直接把 `nf_conntrack_helper` 这个 sysctl 与模块参数一并移除，此后只有规则显式指定 helper 才会生效，需要 ALG 的场合应当显式写规则，并且只在必要的端口上开。

```bash
# 旧内核的手工 helper 写法：只对指定控制连接挂 helper
$ iptables -t raw -A PREROUTING -p tcp --dport 21 -j CT --helper ftp
```

这条命令在显式指定 helper，而不是依赖按端口自动猜测，nftables 侧的做法则是先声明 `ct helper` 对象，再用 `ct helper set` 语句在规则里显式绑定；6.1 之后的新内核上不要再去 `/proc/sys/net/netfilter/` 找 `nf_conntrack_helper` 这个文件，它已经不存在了。

容器与 Kubernetes 场景把连接跟踪的成本放大了一层，容器通常拥有独立的网络命名空间，但报文从容器 veth 进入宿主机网络命名空间之后，宿主机上的 `PRE_ROUTING`、`FORWARD`、`POST_ROUTING` 钩子会再处理一遍，被记进宿主机计数账本的条目主要来自这些跨 veth 的流量，而 `hostNetwork` 的进程直接共享宿主机的命名空间与连接跟踪环境。

kube-proxy 的 iptables 模式会往 `nat` 表的 `PREROUTING` 与 `OUTPUT` 挂规则，把访问 Service ClusterIP 的包 DNAT 到某个 Pod 地址，再通过 `KUBE-POSTROUTING` 里的 `MASQUERADE` 处理需要源地址转换的场景，例如 hairpin 流量与部分 NodePort 流量；这些规则依赖连接跟踪记住 DNAT 映射，ClusterIP 的并发连接数因此会直接消耗宿主机上的 conntrack 容量。

kube-proxy 的 IPVS 模式同样要经过 conntrack 处理 Service 流量，nftables 模式把规则换成了 nft 链，eBPF 数据面则用自己的 BPF map 维护连接跟踪与 NAT 映射，但**「换掉的是记账的位置，不是记账的必要性」**，它仍然需要状态表、哈希、超时与容量上限，只是参数换成了自己的配置项。

在云上安全组场景里，连接跟踪还有一层「单向放行即可」的语义，安全组规则只写去程，回程靠连接跟踪状态放行，具体的云上表现与异常诊断在 [[云原生/云网络数据面与故障定位/04 安全组、conntrack、NAT 与连接异常|安全组与连接跟踪]] 与 [[云原生/Kubernetes核心原理与架构/16 Service、EndpointSlice 与 kube-proxy——从 iptables、IPVS 到 nftables 与 eBPF LB|kube-proxy 与 Service]] 里展开，本文只把内核侧的机制讲透。

容器场景里还有一层容易被忽略的差异：Pod 自己的网络命名空间里通常没有 Service 的 DNAT 规则，报文在宿主机命名空间被 DNAT 到 Pod 地址后才送进 Pod，因此宿主机命名空间的连接跟踪计数承载了这些连接，而 Pod 自己看到的连接跟踪表可能几乎是空的；排查「节点 conntrack 表满导致新连接失败」时，要看的是宿主机命名空间的 `nf_conntrack_count`，不是随便进一个容器 `nsenter` 之后读到的数字。

`conntrackd` 是 conntrack-tools 套件里的守护进程，它通过 ctnetlink 监听条目事件，把连接状态同步到对端，主备切换后已有连接能继续工作，靠的就是对端已经拿到了这些条目；这也解释了为什么高可用网关在切换瞬间既要关注条目同步速率，也要关注两端的超时参数是否一致，否则主备各自按不同时间回收条目，会话就会在切换后莫名消失。

## 表满、观测与边界

讲到这里，连接跟踪的成本已经浮出水面：每一条条目要占内存、参与哈希查找、参与周期扫描、在表满时被挑选淘汰，这三项成本随并发连接数线性增长，于是它从一个实现细节变成了容量规划问题。

`nf_conntrack_max` 是允许的条目数上限，`nf_conntrack_buckets` 是哈希表的桶数，`nf_conntrack_count` 是当前已分配的条目数，三者共同决定表的容量与查找代价；需要先纠正一个流传很广的说法，**当前主线上 `nf_conntrack_max` 的默认值等于桶数**，官方文档明确说明条目会被加入哈希表两次，所以默认配置下表满时平均链长为 2。

桶数在模块加载时按物理内存估算，官方文档给出的口径是总内存除以 16384，并夹在 1024 到 262144 之间；`nf_conntrack_buckets` 与 `nf_conntrack_max` 是全局参数，非初始网络命名空间里这两个 sysctl 只有只读权限，而 `nf_conntrack_count` 显示的是当前网络命名空间的计数。

这组权限关系直接决定了处置位置，容器里的 netns 改不了 `nf_conntrack_max` 与 `nf_conntrack_buckets`，要改必须回到初始命名空间或者宿主机；而 `nf_conntrack_count` 在每个命名空间里各自读，容器里看到的数字只代表那个命名空间的账本，不能拿来判断宿主机的总容量。

另一个容易忽略的上限是期望表 `nf_conntrack_expect_max`，默认值是桶数除以 64，最小为 1；用 FTP、SIP 这类需要 helper 的协议时，期望表也会满，满了之后新的期望建不起来，表现是「控制连接正常，数据连接时好时坏」，与 conntrack 表满的症状很像，但排查方向完全不同。

表满的处理路径值得逐行读一遍，当一条新条目要分配时，内核先用 `atomic_inc_return()` 把当前命名空间的计数加一，再与 `nf_conntrack_max` 比较，如果超过上限，它并不立刻丢弃报文，而是先调用 `early_drop()` 尝试淘汰一条旧条目。

淘汰只在以新条目的哈希值为起点的固定范围内进行，源码里的 `NF_CT_EVICTION_RANGE` 是 8，也就是从新条目所在的桶开始依次向后扫描 8 个桶；候选条目必须属于同一个网络命名空间、已经确认、没有被标记为 `IPS_ASSURED`、也没有处于销毁中，找到就删除并让计数回落，新条目照常建立。

如果 8 个桶扫完一条可淘汰的条目都没找到，才真正进入失败路径，计数回退，打印限速日志，返回 `-ENOMEM`，报文被丢弃；在初始命名空间里日志是 `nf_conntrack: table full, dropping packet`，在其他命名空间里会带上编号，形如 `nf_conntrack: table full in netns <id>, dropping packet`。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    A["新条目申请分配"] --> B["当前命名空间 count 加一"]
    B --> C{"count 是否超过 nf_conntrack_max"}
    C -->|"未超过"| D["正常分配并等待确认"]
    C -->|"超过"| E["early_drop 扫描附近 8 个桶"]
    E --> F{"找到同命名空间、已确认<br/>非 ASSURED、非 DYING 的条目"}
    F -->|"找到"| G["删除旧条目，count 回落"]
    G --> D
    F -->|"没找到"| H["count 回退"]
    H --> I["限速打印 table full 日志"]
    I --> J["返回 -ENOMEM，报文被丢弃"]
    E -.->|"顺手回收已过期条目"| K["nf_ct_gc_expired"]

    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef proc fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    class D,G,K ok
    class H,I,J bad
    class A,B,C,E,F proc
```

如上图所示，表满时内核先尝试牺牲别人的条目来保全新连接，只有附近找不到可牺牲对象时才丢包，这个顺序带来两个反直觉的结论：失败时被丢的不一定是「最新的那条」，而被保下来的新连接也可能挤掉正在建立的正常连接。

日志是限速打印的，同一时间段内只会出现少数几次，所以「日志里只有几条」不代表「只丢了几个包」，拿 `dmesg` 的条数估算影响面是错误的，正确做法是看计数器的增量。

```bash
$ conntrack -S
cpu=0   found=0 invalid=0 ignore=0 insert=123456 insert_failed=0 drop=0 early_drop=0 error=0 search_restart=2
cpu=1   found=0 invalid=3 ignore=0 insert=130211 insert_failed=1 drop=0 early_drop=0 error=0 search_restart=4

$ conntrack -C
18432

$ sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max net.netfilter.nf_conntrack_buckets
net.netfilter.nf_conntrack_count = 18432
net.netfilter.nf_conntrack_max = 65536
net.netfilter.nf_conntrack_buckets = 65536
```

`conntrack -S` 按 CPU 输出一行，`insert` 表示新条目插入哈希表的次数，`insert_failed` 表示插入冲突且未能化解，`drop` 表示连接跟踪自身无法处理而丢包，`early_drop` 表示表满时为腾位置提前淘汰的条目，`invalid` 表示被判成无效的报文，`search_restart` 表示查找期间哈希链变动而重试的次数。

`conntrack -C` 只输出当前条目数，等价于 `nf_conntrack_count`，是告警最直接的输入；`sysctl` 那三行给出当前命名空间的计数与全局上限、桶数，注意 `nf_conntrack_count` 按命名空间读，所以容器里看到的数字与宿主机上的数字是两本账。

如果 `early_drop` 与 `drop` 同时增长，说明表长期处于超限边缘，表里有相当比例的条目是 `ASSURED` 的稳定连接，淘汰机制在部分成功与部分失败之间摇摆，这种形态比单纯的 `drop` 增长更危险，因为它意味着新连接会随机被丢，而老连接毫无感知。

如果再叠加 `search_restart` 增长，就要检查桶数与 max 的比例，只调大 max 不调 buckets 会让平均链长从 2 涨到几十，单次查找要遍历更多节点，在包量大的网关上表现为软中断占用升高、转发延迟抖动，这种退化没有明显报错，只有 `search_restart` 在悄悄上涨。

**只把 `nf_conntrack_max` 调大而不动 `nf_conntrack_buckets`，会把查找成本推高，却不会增加一秒的容量安全**，因为条目上限变大之后，表满的时间点被推后，但平均链长与查找延迟同时恶化，最终在流量高峰以更难定位的方式暴露出来。

GC 与淘汰也不是同一套规则，`gc_worker()` 会跳过未确认或正在销毁的条目，对已过期的条目直接回收，它还有一条对已 `ASSURED` 连接的特殊判断：如果 TCP 状态已经进入 `FIN_WAIT`、`CLOSE_WAIT`、`LAST_ACK`、`TIME_WAIT` 或 `CLOSE` 这类关闭阶段，协议跟踪器的 `can_early_drop` 允许 GC 提前回收；而表满时 `early_drop()` 走的是列表路径，只按同一个命名空间、已确认、非 `ASSURED` 的条件筛，二者不要混为一谈。

观测入口可以分成五类：`conntrack -L` 是内容视图，适合抽样看结构与状态；`conntrack -S` 是计数器视图，回答从开机到现在发生过什么；`conntrack -C` 是总量视图，回答当前用了多少；`/proc/sys/net/netfilter/` 下的 sysctl 是参数视图，回答这台机器的边界设在哪里；`/proc/net/stat/nf_conntrack` 是每个 CPU 的原始统计，回答压力集中在哪个 CPU 上。

```text
# /proc/net/stat/nf_conntrack 的第一行是列名，后续每行对应一个 CPU
entries  clashres found new invalid ignore delete chainlength insert insert_failed drop early_drop icmp_error expect_new expect_create expect_delete search_restart
0000002a  00000000 0001f2a4 00002c11 00000003 00000000 00000000 0001f2a4 0001f2a4 00000000 00000000 00000000 00000000 00000000 00000000 00000000 00000004
```

这个文件输出的是十六进制原始计数，不同内核版本的列名可能与上面略有差异，读之前先看第一行，不要按固定位置取列；真正有信息量的是 `insert`、`insert_failed`、`drop`、`early_drop`、`invalid`、`search_restart` 与 `expect_new`，其中若干列在当前实现里固定输出 0，只是保留列位兼容旧工具。

表满的原因通常可以归成六类，第一类是短连接风暴，客户端频繁建立关闭连接，每条关闭后的连接还要在表里停留 `nf_conntrack_tcp_timeout_time_wait`（默认 120 秒）才被回收，QPS 越高，「已关闭但未过期」的条目越多。

第二类是 UDP 条目滞留，UDP 没有关闭语义，条目只能靠超时回收，`nf_conntrack_udp_timeout` 默认 30 秒，但每个流都要单独占一条；以 DNS 为主的业务如果客户端每次查询换一个源端口，条目产生速率会远高于 TCP 场景下的直觉，QPS 上万时表里就是几十万条。

第三类是超时参数设得太大，有人为了解决「长连接被提前清掉」把 `nf_conntrack_tcp_timeout_established` 从默认五天再往上调，这几乎不会有效果，因为根因通常在中间设备的空闲超时或者应用层心跳，副作用是整个表的滞留时间被拉长；同理，把 `time_wait` 超时调大，会让短连接风暴的条目堆积得更久。

第四类是 NAT 出口汇聚，大量内网主机共享少量公网地址，每条连接都要占一个条目，连接数随内网规模线性增长，而网关的表容量往往按自身业务量规划，没有按被代理的总量规划，这类场景的表满通常伴随端口耗尽一起出现，两者要分开看。

第五类是扫描器制造的条目，全端口扫描会在很短时间内产生海量 `NEW` 条目，其中大部分没有后续报文，只等超时；这一类的特征常是 `invalid` 与 `insert` 一起飙高，而 `ESTABLISHED` 条目数并不相应增长。

第六类是本机只是转发却被跟踪，一台纯三层转发的机器本来完全不需要连接跟踪，但只要它的命名空间里有某个组件调用了连接跟踪钩子，它就会为每一条经过的连接建条目；内核的连接跟踪钩子是按命名空间引用计数启用的，`nf_conntrack.enable_hooks` 这个启动参数可以让它无条件常开，而 iptables 的 `nat`、`-m conntrack`、nftables 的 `ct` 与 helper 都会把钩子拉起来。

处置之前先分类：是条目产生得太快，还是条目滞留得太久，还是本来就不该跟踪，三类问题的解法完全不同，混着调只会让现象更难判断。

分类可以用几个问题快速缩小范围，先看 `nf_conntrack_count / nf_conntrack_max` 的比值，不高就暂时排除容量问题，去看 `timeout` 与业务心跳是否匹配；比值高就抽样看状态分布，大量条目停在关闭过程说明是短连接堆积，大量 `ESTABLISHED` 说明容量本身不够，某几个源地址占据绝大多数条目则多半是在刷连接或者被扫描。

抽样时用 `conntrack -L` 配合过滤条件比整表导出更实用，例如先按协议与目标端口过滤，再用 `head` 截断，或者按源地址统计条目数量，确认是不是某几个客户端在制造连接风暴；整表导出只适合离线分析，在表已经接近上限的机器上执行整表导出本身也会带来可观的 CPU 与内存开销。

再看计数器的组合，`early_drop` 涨说明别人的条目正在被牺牲，`drop` 涨说明真的在丢包，`insert_failed` 涨说明 NAT 转换层面已经在冲突；三个计数单独出现与同时出现对应不同的故障阶段，比只看 `nf_conntrack_count` 一条曲线更能判断当前是「紧张」还是「已经出事」。

调大 `nf_conntrack_max` 只适用于条目数长期贴近上限且内存充裕的场景，每条条目占数百字节量级，容量翻倍内存也翻倍；调大之后要同步考虑桶数，让桶数与 max 保持同量级，考虑每条条目占两个桶位，桶数取 max 可以让平均链长回到 2，取 max 的两倍则接近 1。

缩短超时适用于条目以「已关闭但滞留」为主的场景，代价是空闲的长连接可能被提前清掉，NAT 场景下连接直接断；`notrack` 适用于不需要 NAT 也不需要状态防火墙的流量，代价是同时失去 NAT 与状态判定，并且要覆盖双向；限制新建速率适用于扫描或异常建连是主因的场景，代价是可能误伤正常突发。

关闭与放宽连接跟踪还有几条边界需要说清楚，`notrack` 必须挂在 `raw` 优先级之前，位置放错就完全无效，因为查找已经发生过了；iptables 的写法是在 `raw` 表里用 `CT --notrack`，nftables 的写法是在 `priority raw` 的链里用 `notrack` 语句。

`nf_conntrack_tcp_loose=0` 会让不在表里的非 SYN 包直接判成 `INVALID`，适合希望严格拒绝无状态连接的场景，代价是设备重启后已有长连接全部失效；`nf_conntrack_checksum=0` 会让校验和错误的包也进入跟踪，通常只在卸载场景或特定设备上才考虑，默认保持开启；`nf_conntrack_tcp_be_liberal` 与忽略越窗 RST 的开关则属于放宽状态机校验的手段，安全上要谨慎。

如果机器本身是纯三层转发，可以考虑把连接跟踪挪出路径，但要注意钩子的启用方式：不加载相关模块、不写依赖 `ct` 的规则，或者在边界上用 `notrack` 明确豁免；一旦有组件把钩子拉起来，再想「关掉」就不只是改一个 sysctl 的事，必须找到是谁在引用连接跟踪。

在 eBPF 与 flowtable 的世界里，连接跟踪并没有消失，只是位置变了，Cilium 这类方案在 `tc` 或 XDP 层维护自己的 BPF map 连接跟踪表，自己管理超时、GC 与 NAT 映射；`nf_flowtable` 则把已确认的连接卸载到流表，条目上出现 `IPS_OFFLOAD` 位，老化时间由 `nf_flowtable_tcp_timeout` 与 `nf_flowtable_udp_timeout` 控制，默认都是 30 秒，到期后连接回到 conntrack 继续管理。

**两套连接跟踪并存是容器节点的常态**，同一个连接在 `conntrack -L` 里查不到，可能只是因为它在 BPF map 里，而不是没有跟踪；排障时要先确认流量经过的是 eBPF 数据面还是 netfilter 数据面，再去对应的表里找。

## 总结

在今天这篇文章中，我为你详细讲解了连接跟踪的条目结构、状态机与超时、NAT 绑定关系以及表满时的取舍。

我们先从无状态过滤的局限讲起，看到连接跟踪并不丢包，它只负责给报文记账，这笔账让有状态防火墙有了判定回程包的依据，也让 NAT 有了记住转换关系的地方；条目在 `PRE_ROUTING` 与 `LOCAL_OUT` 的 −200 处建立，只有走到 `POST_ROUTING` 或 `LOCAL_IN` 的 `INT_MAX` 确认点才会进入哈希表。

接着我们拆开了 `struct nf_conn`，看到原始方向与反向方向两条元组、`IPS_*` 状态位、jiffies 到期时刻、`mark`、`zone` 与扩展内存各自的位置，也看清了一条连接在全局哈希表里占两个节点、默认 `max` 等于 `buckets` 是为了让平均链长为 2，以及 `conntrack_gc_work` 如何按桶回收过期条目。

然后我们区分了 `ct state` 与 TCP 状态机，明确了 `ESTABLISHED` 只表示见过双向报文，UDP 同样可以进入这个状态，`RELATED` 依赖期望表，`INVALID` 只打标记不负责丢弃，`UNTRACKED` 会让 NAT 与状态规则同时失效；超时参数的设计取向是把长超时留给稳定连接，把短超时留给握手与关闭的中间态。

最后我们回到 NAT 与表满，看到 `nf_nat_setup_info()` 在首包写入映射与状态位的完整过程，看到 `early_drop()` 在附近 8 个桶里牺牲未 `ASSURED` 的条目、日志限速导致影响面被低估，以及 `conntrack -S` 的计数器如何反推出短连接风暴、UDP 滞留、端口耗尽与扫描流量。

**连接跟踪用每一条连接的内存与查找成本，换来了有状态过滤与地址转换这两个能力，表满时的选择本质上是在「牺牲新连接」与「牺牲老连接」之间按业务连续性做取舍。**

在下一篇文章中，我们会顺着封装与转发继续往下走，进入 [[Linux/网络转发与虚拟网络/10 隧道与封装——tun 与 tap 到 VXLAN 的共性模型|隧道与封装]]，看看报文在进入隧道之后如何被再加上一层头部、以及封装与连接跟踪在路径上如何相互影响。

## 参考资料

1. Linux 内核文档 *Netfilter Conntrack Sysfs variables*，`nf_conntrack_*` 默认值与 `nf_conntrack_buckets`、`nf_conntrack_max` 的官方口径: https://docs.kernel.org/networking/nf_conntrack-sysctl.html
2. Linux 内核源码 `net/netfilter/nf_conntrack_core.c`，条目分配、确认入表、`early_drop()` 与 `gc_worker()`: https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/tree/net/netfilter/nf_conntrack_core.c
3. Linux 内核源码 `net/netfilter/nf_conntrack_proto.c`、`net/netfilter/nf_conntrack_proto_tcp.c`，钩子注册、`ctinfo` 判定与 TCP 状态机: https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/tree/net/netfilter
4. Linux 内核源码 `net/netfilter/nf_conntrack_standalone.c`，`/proc` 输出、sysctl 表与每命名空间计数: https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/tree/net/netfilter/nf_conntrack_standalone.c
5. Linux 内核头文件 `include/net/netfilter/nf_conntrack.h` 与 `include/uapi/linux/netfilter/nf_conntrack_common.h`，`struct nf_conn` 与 `IPS_*` 状态位: https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/tree/include/net/netfilter/nf_conntrack.h
6. Linux 内核源码 `net/netfilter/nf_nat_core.c`、`net/netfilter/nf_nat_proto.c`，NAT 映射计算、端口分配与 `ip_route_me_harder()` 调用: https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/tree/net/netfilter/nf_nat_core.c
7. `conntrack(8)` 手册页，`-L`、`-D`、`-F`、`-C`、`-S`、`-E` 的语义与过滤参数: https://manpages.debian.org/unstable/conntrack/conntrack.8.en.html
8. 内核提交 `b118509076b3`（移除 `nf_conntrack_helper` 开关）: https://github.com/torvalds/linux/commit/b118509076b3 与 conntrack-tools 项目主页: http://conntrack-tools.netfilter.org/
