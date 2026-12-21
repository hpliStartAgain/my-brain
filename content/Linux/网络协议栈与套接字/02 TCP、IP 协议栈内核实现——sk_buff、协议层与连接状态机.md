---
title: "02 TCP、IP 协议栈内核实现——sk_buff、协议层与连接状态机"
date: 2026-12-21
tags: [Linux, 网络, 内核, 性能优化]
keywords: [sk_buff, skb_shared_info, paged frag, skb_clone, inet_protos, netfilter, NF_HOOK, tcp_hashinfo, ehash, TCP 状态机, TIME_WAIT, RTO, CUBIC, GRO, GSO]
aliases: [TCP、IP 协议栈内核实现, sk_buff 结构, 协议层与连接状态机, GRO 与 GSO]
---

# 02 TCP、IP 协议栈内核实现——sk_buff、协议层与连接状态机

**摘要：**

在上一篇文章中，我们沿着一次 `send()` 走完了从 socket 到网卡 DMA 的全景路径，也认识了 fd、`struct file`、`struct socket` 与 `struct sock` 这四级对象，而今天这篇文章，我们把镜头推进到这条路径上最关键的两样东西：承载报文的 `sk_buff`，以及负责分派与推进连接的 TCP/IP 协议层。你平时看到的 `ss` 状态、`tcpdump` 抓到的报文和 `nstat` 里的重传计数，背后其实是同一套数据结构在不同层面的投影，理解它们如何串在一起，才能在遇到超时、丢包或连接堆积时知道该看哪里。本文先拆开 skb 的四指针布局、页片段、引用计数与控制块，再沿着 IP 层的五个 netfilter 钩子点和 `inet_protos` 分派表走到 TCP，接着看 `tcp_hashinfo` 如何用四元组找到连接、11 个状态如何在内核里推进，以及 RTO、延迟确认、零窗口探测、keepalive 与拥塞控制在什么条件下触发，最后解释 GRO 与 GSO 如何在收发两端改变包边界，并把这些机制落回 `ss`、`nstat` 与 `tcpdump` 的观测面。读完之后，你应当能够回答两个问题：一个包在内核里为什么会以这种形态存在，以及一条 TCP 连接此刻在等待什么、下一步由谁推动。

## sk_buff：一个报文在内核里的真实载体

在上一篇文章中，我们跟着一个 `send()` 走到了网卡的发送环，看到数据进入内核后的第一站就是 `sk_buff`，当时我们只把它当成一个装报文的盒子，而今天这篇文章要做的第一件事，就是把这个盒子彻底打开，看看它为什么长成现在这个样子。

教科书里的报文结构体通常假设一个包只属于一个协议、只走一条路径、只被一个消费者处理，而内核面对的现实恰恰相反：一个包会被多层协议依次加头或剥头，会被抓包、转发、防火墙同时观察，还可能在发送队列里等待回复，**skb 的复杂度正是对这些现实约束的正面回答**。

第一条约束是头部必须能原地增删，发送方向每经过一层协议就要在前面插入一段头部，接收方向每经过一层就要把头部剥掉，如果每次都重新分配缓冲区并整体拷贝数据，线速下的 CPU 会全部耗在内存复制上。

第二条约束是长度可变，从几十字节的纯 ACK 到几十 KB 的聚合报文都要能装下，同时还要兼顾 DMA 对物理连续性的要求，这就决定了 skb 不能只靠一段固定的连续内存。

第三条约束是共享，同一个包可能同时被协议栈、抓包钩子与转发路径持有，深拷贝的成本在高包量下不可接受，所以内核需要一套引用计数与写时复制机制，让多个视图共享同一份数据。

第四条约束是跨层信息携带，校验和状态、GSO 类型、时间戳、路由结果这些元数据不属于任何一层协议头，却必须跟着包走完全程，于是 skb 除了数据区还需要一块控制块来存放各层的私有便签。

把这四条约束叠在一起，就得到了 skb 最核心的四指针布局，`head` 与 `end` 标定整段分配内存的边界，`data` 与 `tail` 划出当前有效数据，四者之间形成 headroom、线性数据区与 tailroom 三段空间，可以用一张图把它们的关系立起来。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    H["head 指针"] --> HR["headroom<br/>头部预留空间"]
    HR --> D["data 指针"]
    D --> PAY["线性数据区<br/>data 到 tail"]
    PAY --> T["tail 指针"]
    T --> TR["tailroom<br/>尾部空闲空间"]
    TR --> E["end 指针"]

    classDef ptr fill:#ff79c6,stroke:#ff79c6,color:#282a36
    classDef room fill:#44475a,stroke:#6272a4,color:#f8f8f2
    classDef data fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class H,D,T,E ptr
    class HR,TR room
    class PAY data
```

如上图所示，`head` 与 `end` 在分配后固定不变，真正随协议处理移动的只有 `data` 与 `tail`，发送时每层协议把 `data` 向左推并写入自己的头部，接收时每层协议把 `data` 向右拉并交出数据，**协议封装因此从整体拷贝退化成了指针移动**。

在源码里，这四个指针与长度字段构成了 skb 的骨架，`len` 表示线性数据区的长度，`data_len` 表示页片段里的数据长度，二者相加才是这个包的总长度。

```c
/* include/linux/skbuff.h，节选并简化 */
struct sk_buff {
    union {
        struct {
            struct sk_buff *next;
            struct sk_buff *prev;
        };
    };
    struct sock *sk;              /* 所属 socket，发送记账与唤醒都靠它 */
    unsigned int len;             /* 线性区数据长度 */
    unsigned int data_len;        /* 页片段中的数据长度 */
    unsigned int truesize;        /* 整块 skb 占用的真实内存 */
    refcount_t users;             /* 有多少个指针持有这个 skb */
    char cb[48];                  /* 各层私有的控制块 */
    unsigned char *head;
    unsigned char *data;
    unsigned char *tail;
    unsigned char *end;
    unsigned int cloned:1,
                 head_frag:1,
                 ip_summed:2;
};
```

这段结构里最容易被忽略的是 `data_len` 与 `truesize`，前者说明有效数据并不一定都在 `data` 到 `tail` 之间，后者说明内核记账时看的是整块分配的真实开销，而不是应用写入的载荷字节数，这两个字段会在后面的页片段与缓冲区章节里反复出现。

围绕四个指针的内核 API 都以指针移动为核心，`skb_reserve()` 在分配后把 `data` 与 `tail` 同时右移，为头部预留空间，`skb_push()` 把 `data` 左移并返回新的起始地址，`skb_pull()` 把 `data` 右移并返回剩余长度。

```c
/* 发送方向：预留头部空间，然后自内向外压入协议头 */
skb_reserve(skb, LL_RESERVED_SPACE(dev));
tcp_hdr = skb_push(skb, sizeof(struct tcphdr));
ip_hdr  = skb_push(skb, sizeof(struct iphdr));
/* 接收方向：自外向内剥离协议头 */
skb_pull(skb, sizeof(struct ethhdr));
skb_pull(skb, iph->ihl * 4);
```

上面这段代码里可以看到，发送方向的 `push` 顺序是从 TCP 到 IP 再到链路层，接收方向的 `pull` 顺序正好相反，两步之间没有任何数据拷贝，只有 `data` 指针在分配好的内存里左右移动。

headroom 留多少是内核在分配时就要做的决定，`NET_SKB_PAD`、`LL_RESERVED_SPACE(dev)` 与设备头的长度一起算出一个够用的偏移，预留在常见情况下可以覆盖以太网头、IP 头、TCP 头以及 VLAN 等附加封装。

如果某个封装场景需要的头部空间超过了预留量，`skb_cow_head()` 或 `pskb_expand_head()` 会重新分配一块更大的缓冲区并把原有数据搬过去，这一步才是昂贵的路径，所以驱动与协议层会尽量在分配时就把余量留足。

线性区能装下的数据有限，超过一定大小的报文如果全部塞进连续内存，既会增加高阶分配失败的概率，也会让内存利用率变差，于是 skb 提供了一种非线性结构，把报文主体拆成多个页片段挂在一个描述结构里。

这个描述结构叫 `skb_shared_info`，它位于 `head + end` 指向的位置，里面记录页片段数组 `frags[]` 的个数与每一项的页指针、页内偏移和长度，也记录 `frag_list`、`gso_size`、`gso_segs` 与 `dataref` 等共享和聚合信息。

从字段的排布里可以看到，`skb_shared_info` 把页片段、聚合链表与 GSO 描述放在同一块附加区域里，这些信息不属于某一个 skb 头，而是属于它们共享的那片数据，所以放在数据区尾部、只由 `skb_shinfo()` 按偏移访问，可以让克隆出来的 skb 头保持精简，也能让所有克隆体看到同一份附加元数据。

```c
/* include/linux/skbuff.h，skb_shared_info 节选 */
struct skb_shared_info {
    __u8 flags;
    __u8 meta_len;
    __u8 nr_frags;                /* frags[] 中有效的页片段数 */
    __u8 tx_flags;
    unsigned short gso_size;      /* GSO 每段大小，0 表示未启用 */
    unsigned short gso_segs;
    struct sk_buff *frag_list;    /* 由多个独立 skb 串成的聚合链表 */
    struct skb_frag_struct frags[MAX_SKB_FRAGS];
    refcount_t dataref;           /* 共享数据区的引用计数 */
};
```

这段结构把线性区与页片段描述成同一份载荷的两种存放方式，`frags[]` 里的每一项把一段页内区间交给协议栈或网卡，`frag_list` 则用父 skb 串起多个独立子 skb，GRO 聚合出来的包属于后一种形态，而 `sendfile()` 生成的包属于前一种形态，两者都能沿着同一个发送接口交给驱动。

访问非线性 skb 的代码不需要关心数据到底在线性区还是页里，`skb_headlen()` 给出线性区长度，`skb_header_pointer()` 与 `skb_copy_bits()` 会按偏移跨区取值，只有需要修改或校验头部时才会用 `pskb_may_pull()` 把头部数据拉到线性区。

页片段与协议处理的边界值得提前说明，IP 头、TCP 头与选项必须能在连续地址上直接寻址，所以它们始终落在线性区，而页片段只承载载荷；当协议层发现某个字段不在线性区时，会先调用 `pskb_may_pull()` 把所需的前缀拉进来，拉不动才会触发线性化。

除了载荷之外，skb 还带了一组不进入任何协议头的元数据，例如收发设备 `dev`、入口接口索引 `skb_iif`、时间戳 `tstamp`、哈希值 `hash`、VLAN 标记以及校验和状态 `ip_summed` 与 `csum`，这些字段让路由、抓包、流表与统计模块在不重新解析报文的情况下取到需要的信息，这也是 skb 看起来字段繁多的直接原因。

收包路径上的页片段与驱动缓冲区管理紧密配合，驱动初始化 RX 环时把大块页面切成等长的缓冲区挂到环上，收到帧后用 `build_skb()` 把这块内存包装成 skb，并用 `head_frag` 标志说明头部也落在页里，这样分配与回收都只是常数级的指针操作，不必为每个包都去 slab 或伙伴系统走一趟，代价是缓冲区的尺寸按最坏情况的帧长预留。

这种结构直接成全了 `sendfile()` 与 `splice()` 这类零拷贝路径，文件内容原本就以页的形式躺在 Page Cache 里，发送时内核只需要把页缓存页的引用挂进 skb 的 `frags[]`，再让网卡通过 SG-DMA 从多个不连续的页里收集数据，数据全程不必进入用户缓冲区，关于这条路径的完整数据流我在 [[Linux/网络协议栈与套接字/05 零拷贝技术全景——sendfile、splice 与 DMA gather|零拷贝技术全景]] 那一篇里已经拆过。

同一个包被多个消费者持有是内核里的常态，抓包钩子只要一个只读视图，转发路径可能需要另一份头部指针，而原始报文还要留在发送队列里等待 ACK，skb 用三级机制来处理这种共享，分别是引用计数、克隆与写时复制。

第一级是 `skb_get()`，它只把 `users` 引用计数加一，返回的是同一个 skb 指针，任何一方都不能修改数据区，只适合观测与临时持有；第二级是 `skb_clone()`，它从专用的 `skbuff_fclone_cache` 里分配一个新的 skb 头，复制指针与元数据但共享数据区，同时把 `skb_shared_info` 的 `dataref` 加一，并给双方打上 `cloned` 标记。

第三级是 `skb_cow()`、`skb_unclone()` 与 `skb_make_writable()` 这类写时复制入口，当某个持有者确实要修改共享数据区时，它们会检查引用计数与克隆标记，必要时复制出一份独占的数据缓冲区，Netfilter 里凡是修改地址或端口的钩子，都必须先经过这一步。

把 skb 从分配、封装、共享到释放的生命周期画出来，引用计数在其中的位置就很清楚了。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    A["分配 skb<br/>__alloc_skb 或 napi_alloc_skb"] --> B["填充数据与协议头<br/>skb_put 与 skb_push"]
    B --> C{"需要多个持有者？"}
    C -->|"否"| D["发送或入队<br/>等待 ACK 或交给应用"]
    C -->|"是"| E["skb_get 增加 users<br/>skb_clone 增加 dataref"]
    E --> F["多个视图共享数据区<br/>写入前走 skb_cow"]
    F --> D
    D --> G["consume_skb 正常释放"]
    D --> H["kfree_skb 丢弃并留下 tracepoint"]
    G --> I{"users 与 dataref 归零？"}
    H --> I
    I -->|"是"| J["归还 skb 头与数据页"]
```

如上图所示，`skb_get()` 增加的是 skb 本身的引用，`skb_clone()` 增加的是共享数据区的引用，真正决定数据内存何时释放的是 `dataref`，而 `users` 决定 skb 头何时释放，这两本账分开记，才能让克隆体各自拥有不同的头部指针位置而不影响数据生命周期。

生命周期的终点由两个函数负责，`consume_skb()` 表示正常消费完毕，`kfree_skb()` 表示异常丢弃并会触发 drop tracepoint，两者最终都调用 `skb_release_all()` 释放头部、数据区与页片段，只是语义和可观测性不同。

发送方向上的 skb 通常带一个析构函数，`skb_set_owner_w()` 在把 skb 交给发送队列时把 `sk` 指向所属 socket，并把析构函数设为 `sock_wfree`，当 skb 最终被释放时，`sock_wfree()` 会把它的 `truesize` 从 `sk_wmem_alloc` 里扣掉，这也是发送缓冲区账本能够自动回收的根本原因。

控制块 `cb[48]` 是各层自己的便签，TCP 用 `TCP_SKB_CB(skb)` 在这块空间里保存 `seq`、`end_seq`、`tcp_flags`、`sacked` 与重传计数，IP 层也会在进入自己处理时使用这块空间，所以它只在当前层的处理范围内有效，跨层读取别人的 `cb` 是典型越界。

接收方向的生命周期与发送方向并不对称，驱动在初始化 RX 环时就预先分配好缓冲区，网卡用 DMA 把帧写进去，驱动再用 `build_skb()` 把这片内存包装成 skb 并交给 NAPI，所以接收侧很多 skb 并不是在收包那一刻才从 slab 分配的，而是早就等在了内存里。

发射侧的 skb 则多为按需分配，`__alloc_skb()` 从 `skbuff_head_cache` 取头、从页分配器或 kmalloc 取数据区，`napi_alloc_skb()` 走 NAPI 专用的页片段缓存来减少分配开销，这些差别在高速收发场景下会直接体现为缓存命中率与内存碎片。

**`sk_buff` 管理的是同一份数据的多视图所有权与生命周期。**

## 从网卡到传输层：IP 分派与 netfilter 的五个钩子点

把报文从网卡送到 TCP 的这条路，可以分成驱动到 IP、IP 内部的分路、IP 到传输层的分派三段，上一节讲的 skb 就是在这条路上被反复传递的载体。

NAPI 轮询从 RX 环取出一批帧并包装成 skb 后，会先经过 GRO 聚合，再通过 `netif_receive_skb()` 进入协议栈的分发层，`__netif_receive_skb_core()` 根据以太网类型找到注册的协议处理函数，IPv4 的入口就是 `ip_rcv()`。

在 `ip_rcv()` 里，`ip_rcv_core()` 先检查 IP 版本、首部长度、总长度与首部校验和，发现格式不合法就直接丢弃并计数，通过之后才进入 `NF_HOOK(NFPROTO_IPV4, NF_INET_PRE_ROUTING, ...)`，把包交给 netfilter 的入向第一道钩子。

netfilter 在 IPv4 路径上定义了五个钩子点，分别是 `NF_INET_PRE_ROUTING`、`NF_INET_LOCAL_IN`、`NF_INET_FORWARD`、`NF_INET_LOCAL_OUT` 与 `NF_INET_POST_ROUTING`，iptables、nftables、conntrack 与各种 NAT 实现都注册在这些点上，按优先级组成一条钩子链。

钩子函数的返回值决定包的命运，`NF_ACCEPT` 表示继续走主路径，`NF_DROP` 表示丢弃并释放 skb，`NF_STOLEN` 表示钩子接管了这个包、主路径不再处理，`NF_QUEUE` 则把包交给用户态队列，`nf_hook()` 在没有任何规则时通过静态键直接放行，避免为每包付出无意义的遍历成本，关于钩子点与 nftables 的完整用法可以对照 [[Linux/网络转发与虚拟网络/08 netfilter 与 nftables——五个钩子点与它们挂的东西|netfilter 与 nftables]]。

钩子链的先后顺序由注册优先级决定，conntrack 通常在 `NF_IP_PRI_CONNTRACK`（-200）处先建立连接状态，mangle 表在 `NF_IP_PRI_MANGLE`（-150）处改写 TOS 与 mark，目的地址 NAT 在 `NF_IP_PRI_NAT_DST`（-100）处改写目的地址，filter 在优先级 0 处做过滤，源地址 NAT 在 `NF_IP_PRI_NAT_SRC`（100）处改写源地址，nftables 链也按自己的优先级插入这条链，理解了顺序才能明白为什么同一个包在不同钩子上看到的地址可能不同。

过了 `PRE_ROUTING` 之后，`ip_rcv_finish_core()` 要决定这个包是交给本机还是转发出去，它通过 `ip_route_input_noref()` 查询 FIB 表，把选中的路由结果挂到 `skb_dst(skb)` 上，目的地不在本机也不允许转发时，包会在这里被当作 martian 或不可达报文丢掉。

路由决策查的不是什么缓存表，Linux 从 3.6 起就移除了路由缓存，`ip_route_input_noref()` 每次通过 `fib_lookup()` 按最长前缀匹配查 FIB，结果挂在 skb 的 `_skb_refdst` 与 `dst_entry` 上供本次发送使用，策略路由、多路由表与 `ip rule` 的匹配也都在这一步完成，想理解转发与容器网络的路由行为可以对照 [[Linux/网络转发与虚拟网络/05 路由表与转发决策——FIB、最长前缀与 ip route get|路由表与转发决策]]。

在较新的内核里还有一个优化叫早期解复用，`ip_rcv_finish_core()` 会在路由查找之前尝试调用 TCP 的 `early_demux` 钩子，用四元组直接找到已建立的 socket 并把路由结果与 socket 引用挂到 skb 上，等包到传输层时就不必再查一次哈希表，这个开关由 `net.ipv4.ip_early_demux` 控制，默认开启。

在进入 `ip_rcv()` 之前，`__netif_receive_skb_core()` 还会遍历 `ptype_all` 与 `ptype_base` 两张协议类型链表，AF_PACKET 套接字也就是 `tcpdump` 使用的入口注册在 `ptype_all` 上，因此它能看到进入协议栈的包，而 raw socket 的处理 `raw_local_deliver()` 插在 IP 层交付本机之后、传输协议 handler 之前，抓包工具与原始套接字因此站在不同的观测位置，看到的内容并不总是同一份。

路由结果把包分到两条完全不同的路上，`ip_local_deliver()` 处理本机交付，`ip_forward()` 处理转发；本机交付的包如果带有分片标志，会先在 `ip_defrag()` 里按 `ipfrag` 队列重组，重组完成后再经过 `NF_INET_LOCAL_IN` 钩子进入传输层分派。

传输层分派发生在 `ip_local_deliver_finish()` 调用的 `ip_protocol_deliver_rcu()` 里，它先用协议号在 `inet_protos[]` 数组里取出注册的 `struct net_protocol`，再调用它的 `handler`，协议号 6 对应 `tcp_v4_rcv()`，17 对应 `udp_rcv()`，1 对应 `icmp_rcv()`，协议模块在加载时通过 `inet_add_protocol()` 把处理函数挂进这张表。

```c
/* net/ipv4/ip_input.c，简化示意 */
static int ip_local_deliver_finish(struct net *net, struct sock *sk, struct sk_buff *skb)
{
    return ip_protocol_deliver_rcu(net, skb, ip_hdr(skb)->protocol);
}
/* ip_protocol_deliver_rcu 中按协议号查找处理函数 */
const struct net_protocol *ipprot;
ipprot = rcu_dereference(inet_protos[protocol]);
ret = ipprot->handler(skb);
```

这段代码里可以看到，IP 层并不认识 TCP 的状态与端口，它只负责把包按协议号交给对应的 handler，`inet_protos[]` 由 RCU 保护，协议模块注册与注销时不需要让收包路径停下来，这也是内核能在不改 IP 层代码的情况下接入新传输协议的原因。

转发分支的包永远不会进入传输层，`ip_forward()` 检查接口是否允许转发、把 TTL 减一并检查是否到期，然后经过 `NF_INET_FORWARD` 钩子，再由 `ip_forward_finish()` 交给 `ip_output()` 与 `NF_INET_POST_ROUTING` 送出，这条路上没有 socket 参与，CPU 花的时间只与包量和路由规则有关。

转发的异常路径同样依赖 ICMP，TTL 减到零时内核回一个 ICMP Time Exceeded，包太大而出口 MTU 放不下且 DF 位被置位时回一个 ICMP Fragmentation Needed，路径 MTU 发现就是靠这些差错报文逐步收敛的，如果防火墙把 ICMP 全部拦掉，最常见的现象就是小包正常、大包卡住。

```c
/* net/ipv4/ip_forward.c，简化示意 */
int ip_forward(struct sk_buff *skb)
{
    if (ip_hdr(skb)->ttl <= 1)
        return -EINVAL;             /* 回送 ICMP Time Exceeded */
    ip_decrease_ttl(skb);
    return NF_HOOK(NFPROTO_IPV4, NF_INET_FORWARD,
                   net, sk, skb, skb->dev, rt->dst.dev,
                   ip_forward_finish);
}
```

这段代码保留了转发路径最基本的三个动作，检查 TTL、递减 TTL、交给 `NF_INET_FORWARD` 钩子并最终从出口发走，钩子返回 `NF_DROP` 时 skb 会在这里被释放，不会再进入 `ip_forward_finish()`，所以转发链上的规则既能看到入口设备也能看到出口设备。

发送方向的分派从 `tcp_transmit_skb()` 开始，它把 TCP 头填好之后调用 `ip_queue_xmit()`，后者完成路由并把包交给 `__ip_local_out()`，在 `NF_INET_LOCAL_OUT` 钩子之后进入 `dst_output()`，再经 `ip_output()` 与 `NF_INET_POST_ROUTING` 到达 `ip_finish_output()`。

`ip_finish_output()` 负责处理 MTU 与分段，如果包的大小超过出口 MTU 且没有 GSO 标记，它会走 `ip_fragment()` 拆成多个分片，如果是 GSO 包则把分段推迟给后面的软件或网卡；通过之后 `ip_finish_output2()` 调用邻居子系统，把下一跳的 MAC 地址解析与报文发送交给 `neigh_output()`。

邻居子系统在不知道下一跳 MAC 时会调用 `neigh_resolve_output()`，把待发的 skb 暂存在邻居项的 `arp_queue` 里并发起 ARP 请求，等 ARP 回复后再把队列里的包发出去，随后报文进入 `dev_queue_xmit()`，经过 qdisc 排队，最终由驱动的 `ndo_start_xmit()` 写入 TX 环并交给网卡 DMA。

邻居项有自己的状态机，解析中处于 `NUD_INCOMPLETE`，收到 ARP 回复后进入 `NUD_REACHABLE`，老化后变成 `NUD_STALE`，下一次发送时重新探测，`arp_queue` 的长度与 `gc_thresh` 系列参数决定了邻居表在大量并发解析时的排队与回收行为，ARP 请求发不出去时上层看到的往往只是「连接超时」，而不是一个明确的 ARP 错误。

把接收与发送两条路以及五个钩子点画在一张图上，就能看清 IP 层在协议栈里的位置。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph RX["接收路径"]
        NIC["网卡 DMA 写入 RX 环"] --> NAPI["NAPI 与 GRO"]
        NAPI --> IPR["ip_rcv 与 PRE_ROUTING"]
        IPR --> ROUTE{"路由决策"}
        ROUTE -->|"本机交付"| LOCAL["ip_local_deliver<br/>分片重组与 LOCAL_IN"]
        ROUTE -->|"转发"| FWD["ip_forward<br/>TTL 递减与 FORWARD"]
        LOCAL --> PROTO["inet_protos 按协议号分派"]
        PROTO --> TCPR["tcp_v4_rcv"]
        FWD --> POST["ip_output 与 POST_ROUTING"]
    end
    subgraph TX["发送路径"]
        TCPT["tcp_transmit_skb"] --> LOCALOUT["ip_queue_xmit 与 LOCAL_OUT"]
        LOCALOUT --> IPOUT["ip_output 与 POST_ROUTING"]
        IPOUT --> FIN["ip_finish_output 与邻居子系统"]
        FIN --> QD["qdisc 与网卡驱动"]
    end
    TCPR -.->|"连接处理与回复"| TCPT
```

如上图所示，本机收包与转发在路由决策处分开，五个 netfilter 钩子分别立在 PRE_ROUTING、LOCAL_IN、FORWARD、LOCAL_OUT 与 POST_ROUTING 上，转发路径只经过其中两个钩子，不进入传输层，而发往本机的包要依次经过 PRE_ROUTING 与 LOCAL_IN 才到达 TCP，**这套结构把「包在哪里」变成了可以挂载策略的坐标**。

在具体实现上，`ip_rcv()`、`ip_local_deliver()`、`ip_forward()`、`__ip_local_out()` 与 `ip_output()` 这五个位置直接调用 `NF_HOOK`，钩子链的顺序由注册时的优先级决定，conntrack 通常以较高的优先级先做连接跟踪，NAT 再根据连接状态改写地址与端口，nftables 规则再按优先级挂载。

钩子点的位置也直接决定了排障方法，如果包在本机抓到了、但没有进入应用的 socket，用 `nft list ruleset` 与 `conntrack -S` 检查 `PRE_ROUTING` 与 `LOCAL_IN` 上的规则和连接跟踪表，往往比盯着应用日志更快找到丢包位置，而转发场景则要额外检查 `FORWARD` 链与路由配置。

IP 层的分派只回答两个问题：这个包应该去本机还是去下一跳，以及到了本机之后应该交给哪个传输协议，**IP 层只负责把包交给正确的协议入口**。

## 从四元组到连接：tcp_hashinfo 与状态机的推进

包进入 `tcp_v4_rcv()` 之后，遇到的第一件事是找到它所属的连接，TCP 连接由源 IP、源端口、目的 IP、目的端口四元组唯一标识，但一个系统里可能有百万条连接、同一端口上可能同时有多个监听 socket、还有大量处于 TIME_WAIT 的影子连接，查找结构必须把这些情况都覆盖进去。

内核把 TCP 的三张查找表放在全局的 `tcp_hashinfo` 里，第一张是 `ehash`，按四元组哈希存放所有非监听状态的连接；第二张是监听表，较新的内核用 `lhash2` 组织，按目的端口与地址通配规则查找监听 socket；第三张是 `bhash`，按端口和地址记录 bind 占用关系，用来判定端口冲突与端口分配。

`ehash` 的桶数在系统启动时按物理内存规模计算，之后不会动态扩容，桶数足够大时冲突链的平均长度可以被压在很低的水平，所以高并发下的连接查找瓶颈通常不在哈希表本身，而在每条连接的内存占用、文件描述符上限与端口资源。

查找顺序体现的是快慢路径分离的思路，`__inet_lookup_skb()` 先用四元组查 `ehash`，这是绝大多数已建立连接报文的命中路径；查不到再查监听表，监听表的匹配规则是具体地址优先于通配地址，同一个端口上如果同时存在绑定 `0.0.0.0` 与绑定具体 IP 的 socket，内核会选更具体的那一个，开启 `SO_REUSEPORT` 时还要在同组 socket 之间按四元组做一次哈希分摊。

查找到 socket 之后，内核必须先调用 `sock_hold()` 增加引用计数，再处理包，因为查找与关闭可能在不同 CPU 上并发发生，如果没有持有引用，socket 可能在处理中途被释放；`tcp_v4_rcv()` 在一个 RCU 读侧临界区与桶锁的保护下完成查找，处理结束后再调用 `sock_put()` 释放引用。

查不到连接的包不会被静默处理，如果四元组对应一个未监听的端口，内核会回复 RST，如果目的地址本身不可达则会回复 ICMP 不可达，这些回复都来自 `tcp_v4_send_reset()` 与 `icmp_send()`，它们让对端尽快结束等待，而不是把连接挂到超时。

查到的 socket 还要根据状态分岔，命中 `TCP_TIME_WAIT` 时对象其实是一个轻量的 `inet_timewait_sock`，由 `tcp_timewait_state_process()` 处理迟到的报文并决定是否复用或回复；命中 `TCP_NEW_SYN_RECV` 时对象是一个 `request_sock`，由 `tcp_check_req()` 校验第三个 ACK 并创建完整的子 socket；命中监听状态时进入 `tcp_rcv_state_process()` 处理握手，只有已建立连接才会走 `tcp_rcv_established()` 的快路径。

把 `tcp_v4_rcv()` 的主干写成伪代码，查找之后的四个分岔就非常直观了。

```c
/* net/ipv4/tcp_ipv4.c，简化示意 */
int tcp_v4_rcv(struct sk_buff *skb)
{
    struct sock *sk;
    if (!pskb_may_pull(skb, sizeof(struct tcphdr)))
        goto discard;
    if (tcp_v4_checksum_init(skb))
        goto discard;

    sk = __inet_lookup_skb(&tcp_hashinfo, skb, __tcp_hdrlen(skb));
    if (!sk)
        return tcp_v4_send_reset(...);
    if (sk->sk_state == TCP_TIME_WAIT)
        return tcp_timewait_state_process(inet_twsk(sk), skb, th);
    if (sk->sk_state == TCP_NEW_SYN_RECV)
        return tcp_check_req(sk, skb, ...);
    return tcp_v4_do_rcv(sk, skb);
}
```

这段伪代码省略了锁、引用计数与统计，但保留了主干上的四个分岔，`TCP_TIME_WAIT` 走轻量对象，`TCP_NEW_SYN_RECV` 走请求对象，监听与已建立连接都进入 `tcp_v4_do_rcv()` 后再按状态细分，查找与分岔的顺序正是前面讲到的快慢路径排序。

进入连接之后，TCP 还要做序号与时间戳的合法性检查，`tcp_validate_incoming()` 用 `before()` 与 `after()` 比较序号是否落在接收窗口内，用 PAWS 检查时间戳是否回绕，序号窗口外的包通常被丢弃，但某些场景下内核会回复一个 challenge ACK 告诉对端当前的正确序号，这种 ACK 有助于穿越中间盒与旧连接的残骸，但数量受 `tcp_challenge_ack_limit` 限制，防止被用来探测端口。

一条连接的生命周期被 RFC 793 归纳为 11 个状态，Linux 在 `enum tcp_states` 里忠实实现了这些状态，另外还加了一个内部状态 `TCP_NEW_SYN_RECV` 用来标记尚未升级为完整 sock 的半连接请求，用户态 `ss` 看到的 SYN_RECV、ESTAB、TIME-WAIT 等名称都是这些状态在观测面上的投影。

把状态与转移条件画成状态图，是理解握手、挥手与异常关闭最快的方式。

```mermaid
%%{init: {'theme': 'dracula'}}%%
stateDiagram-v2
    [*] --> CLOSED
    CLOSED --> LISTEN: listen()
    CLOSED --> SYN_SENT: connect()
    LISTEN --> SYN_RCVD: 收到 SYN
    SYN_SENT --> ESTABLISHED: 收到 SYN 与 ACK
    SYN_SENT --> SYN_RCVD: 同时打开
    SYN_RCVD --> ESTABLISHED: 收到 ACK
    ESTABLISHED --> FIN_WAIT_1: 本端 close
    ESTABLISHED --> CLOSE_WAIT: 收到 FIN
    FIN_WAIT_1 --> FIN_WAIT_2: 收到 ACK
    FIN_WAIT_1 --> CLOSING: 同时关闭收到 FIN
    FIN_WAIT_1 --> TIME_WAIT: 收到 FIN 与 ACK
    FIN_WAIT_2 --> TIME_WAIT: 收到 FIN
    CLOSING --> TIME_WAIT: 收到 ACK
    CLOSE_WAIT --> LAST_ACK: 本端 close
    LAST_ACK --> CLOSED: 收到 ACK
    TIME_WAIT --> CLOSED: 2MSL 超时
```

如上图所示，主动关闭从 FIN_WAIT_1 出发，收到对端 ACK 后进入 FIN_WAIT_2，再收到 FIN 进入 TIME_WAIT；被动关闭从接收 FIN 进入 CLOSE_WAIT，必须由应用调用 close 发出自己的 FIN 才会进入 LAST_ACK；CLOSING 只出现在双方几乎同时关闭的少见路径上，**状态机的价值在于把「连接现在缺什么」变成了一眼可读的事实**。

三次握手在客户端的入口是 `tcp_connect()`，它设置 `TCP_SYN_SENT`、构造 SYN 并调用 `tcp_transmit_skb()` 发出，同时启动 SYN 重传定时器，收 SYN 与 ACK 后由 `tcp_rcv_synsent_state_process()` 发送 ACK、调用 `tcp_finish_connect()` 并进入 ESTABLISHED。

服务端的握手入口是 `tcp_conn_request()`，收到 SYN 后它会创建一个 `request_sock` 而不是完整的 `tcp_sock`，把四元组、初始序号与定时器记在半连接对象里，回复 SYN 与 ACK 并进入 SYN_RCVD；当第三个 ACK 到达时，`tcp_check_req()` 校验它并调用 `tcp_v4_syn_recv_sock()` 创建完整的子 socket，子 socket 进入监听 socket 的 accept 队列，等待 `accept()` 取走。

监听与建立连接之后的哈希归属也在这条路径上完成，监听 socket 调用 `listen()` 时由 `inet_csk_listen_start()` 加入监听表并初始化 accept 队列，第三次握手完成后子 socket 由 `inet_csk_complete_hashdance()` 插入 ehash 并放进 accept 队列，`accept()` 只是从队头取走一个已经建好的 socket 并分配文件描述符，所以队列里放的是完整的连接对象，而不是半连接。

三次握手的 SYN 报文还会协商一组 TCP 选项，MSS、SACK 允许、窗口缩放因子与时间戳都在这里交换，服务端把这些值存进 `request_sock` 与子 socket 的 `rx_opt`，客户端收到 SYN 与 ACK 后也会更新 `mss_cache` 与窗口缩放因子，后续的发送大小、SACK 恢复、PAWS 检查与滑动窗口都依赖这次协商，选项一旦在握手时定下，连接存续期间通常不会再变。

半连接队列与 accept 队列是两条不同的队列，前者放 `request_sock`，由 `tcp_max_syn_backlog` 限制，后者放已经完成三次握手的子 socket，由监听时传入的 backlog 与 `somaxconn` 限制；队列溢出时内核可能丢弃新的 SYN，也可能在开启 syncookies 时把连接信息编码进 SYN 与 ACK 的初始序号里，等 ACK 回来再重建连接，从而避免为每个半连接都保存状态。

关闭路径比打开路径多一次交互，原因在于 TCP 支持半关闭，主动关闭方发出 FIN 只表示自己不再发送数据，仍然可以接收数据，所以接收方要先回 ACK 表示确认，等自己的数据发完再发 FIN，FIN 与 ACK 之间可能隔着任意多的数据，两个方向不能合并。

主动调用 `close()` 会进入 `tcp_close()`，它把状态推进到 FIN_WAIT_1 并调用 `tcp_send_fin()` 发出 FIN；被动收到 FIN 时，`tcp_rcv_state_process()` 把状态改成 CLOSE_WAIT 并回复 ACK，此后连接能不能继续走到 LAST_ACK，完全取决于应用有没有调用 `close()`，内核不会替应用做这个决定。

当双方都发完 FIN 并确认之后，主动关闭方要进入 TIME_WAIT 等待 2MSL，Linux 的 MSL 是 30 秒，因此 `TCP_TIMEWAIT_LEN` 是 60 秒，等待的意义有两个，一是确保最后一个 ACK 对端能收到，如果它丢了，对端会重传 FIN，本地还能补发 ACK，二是让这条连接的旧报文在网络上自然消亡，避免同四元组的新连接收到旧包的干扰。

TIME_WAIT 只由主动关闭方承担，每个条目在 Linux 里会被降级成轻量的 `inet_timewait_sock`，不再保留拥塞窗口、RTT 采样与收发缓冲区，因此大量 TIME_WAIT 的主要风险不是内存，而是出向连接的临时端口被占满，最终表现为 `connect()` 返回 `EADDRNOTAVAIL`。

出向短连接场景常用 `tcp_tw_reuse` 复用 TIME_WAIT 端口，但它只在开启时间戳且仅对出向连接生效，`tcp_tw_recycle` 因为对 NAT 后的多主机时钟判断有缺陷，已经在 Linux 4.12 中被移除，今天再看到「打开 recycle 提升性能」的说法已经过时，真正治本的办法是连接池与长连接。

与 TIME_WAIT 相反，CLOSE_WAIT 堆积几乎总是应用没有关连接，`ss -tan state close-wait` 能列出这些连接及其所属进程，若某个进程上有成千上万条 CLOSE_WAIT 且 `Recv-Q` 长期不为零，说明对端已经断开而本地应用既没有读完数据也没有调用 `close`，文件描述符与内核内存会被一点点耗尽。

同时打开与同时关闭是状态机里两条少见的分支，同时打开时双方都从 SYN_SENT 进入 SYN_RCVD 并最终建立连接，同时关闭时双方都从 FIN_WAIT_1 进入 CLOSING，各自收到对方的 ACK 后再进入 TIME_WAIT，它们在生产里出现概率很低，但状态图里保留这些边，是因为协议必须对任意报文到达顺序给出确定的状态。

RST 是另一条不想走完整挥手时的快速退出路径，应用可以设置 `SO_LINGER` 的超时为零让 `close()` 直接发送 RST，内核在收到非法报文、连接超时或半开连接收到数据时也会主动发送 RST，RST 会立刻释放连接状态并丢弃未发送的数据，代价是对端可能来不及处理已经到达的应用数据。

收到 RST 时内核由 `tcp_reset()` 处理，先校验序号是否合法，合法则把 `sk_err` 置为 `ECONNRESET` 并唤醒所有等待者，应用下一次 `recv()` 或 `send()` 会拿到这个错误，`getsockopt(SO_ERROR)` 也能读到它；监听 socket 收到 RST 不会退出监听状态，已建立连接收到合法 RST 则直接释放，不经过 FIN_WAIT 与 TIME_WAIT 的等待。

## 定时器、重传与窗口：可靠性在内核里如何计时

状态机只规定了连接在各个状态之间怎么迁移，真正让 TCP 可靠的是定时器与重传机制，它们负责在报文丢失、确认迟到或对端暂时没有缓冲区时，让发送方知道什么时候该等、什么时候该重发、什么时候该放弃。

Linux 里与连接相关的定时器主要有几类，`inet_connection_sock` 里有重传定时器 `icsk_retransmit_timer` 与延迟确认定时器 `icsk_delack_timer`，`struct sock` 上有用于 keepalive 的 `sk_timer`，TIME_WAIT 状态的连接则用轻量对象里的 `tw_timer` 来计时，这些定时器都挂在每个 CPU 的定时器轮上，而不是为每个连接开一个内核线程。

重传定时器的核心是 RTO 的估算，按 RFC 6298 的思路，内核维护平滑往返时间 `srtt_us` 与往返时间偏差 `mdev_us`，每次收到有效 RTT 样本就更新这两个值，再把 RTO 算成平滑 RTT 加上若干倍偏差的保守上界，偏差越大说明路径抖动越厉害，重传等待就应该越长。

计算公式看起来简单，工程上的边界却在几处细节里，内核给 RTO 设了一个下限 `TCP_RTO_MIN`，通常是 200 毫秒，因为数据中心里的 RTT 往往不到 1 毫秒，如果没有下限，轻微抖动就会触发大量误重传；上限 `TCP_RTO_MAX` 是 120 秒，超过之后继续超时只会让连接在无效等待中消耗资源，路由还可以通过 `rto_min` 针对特定路径覆盖这个下限。

重传会触发指数退避，第一次超时后 RTO 翻倍，第二次再翻倍，直到达到上限，同时 `icsk_backoff` 记录当前退避次数，`tcp_retries2` 决定最多重试多少次，默认值 15 对应十几分钟量级的静默等待，超过之后连接被判定失败，应用在下一次系统调用时收到错误，这也是拔掉网线后应用往往要等很久才察觉的原因。

RTT 采样有一个著名的 Karn 算法约束，被重传过的报文不能用来计算 RTT，因为你无法区分最后到达的 ACK 确认的是第一次发送还是重传，若把它当作首次发送的回包，会把 RTT 算得偏小，进而让 RTO 偏激进，引发更多误重传，内核在 `tcp_rtt_estimator()` 里只接受没有重传标记的样本。

只靠超时重传的效率太低，一个 RTO 可能长达数百毫秒，而网络中大量丢包是偶发的单包丢失，接收方重复发送的 ACK 本身就是丢包信号，当发送方连续收到三个重复 ACK 时，可以推断缺口之前的报文已经丢失，于是立刻重传缺口而不等定时器，这就是快速重传。

累计确认只能告诉发送方缺口之前的数据到了，无法说明缺口之后哪些分段已经收到，SACK 选项把接收方收到的非连续区间写进 TCP 选项，发送方据此只补缺口、不重复发送已经到达的段，DSACK 则进一步报告重复收到的区间，帮助发送方区分误重传与严重乱序，较新的内核还加入了 RACK 与 TLP 这类基于时间的丢包检测，用来减少超时等待。

快速重传之后进入快速恢复，`tcp_enter_recovery()` 把慢启动阈值 `snd_ssthresh` 降到在途数据的一半左右，`tcp_cwnd_reduction()` 收缩拥塞窗口，但不会像超时那样把窗口打回原点；超时重传会被视为网络严重拥塞，`tcp_enter_loss()` 把窗口压回慢启动的起点，再重新增长，这两种丢包信号对吞吐的影响完全不同，**快速重传与超时重传的分野，决定了丢包恢复是等一个 RTT 还是等一个 RTO**。

拥塞控制由 `icsk_ca_ops` 指向的算法实现，Linux 的默认算法从较老内核的 Reno 换成了 CUBIC，4.9 之后又加入了 BBR，算法通过 `snd_cwnd`、`snd_ssthresh` 与 ACK 节奏决定每个 RTT 能多发多少数据，慢启动阶段每轮 ACK 大约把窗口翻倍，到阈值后转入拥塞避免，改为线性增长。

拥塞控制算法不是散落在 TCP 代码里的条件判断，而是通过一张 `tcp_congestion_ops` 函数表接入的模块，连接建立时 `tcp_init_congestion_control()` 按 `tcp_congestion_control` 系统参数选出算法并绑定到 `icsk_ca_ops`，之后的 `cong_avoid`、`ssthresh`、`undo_cwnd`、`set_state` 等回调都由这张表分发。

```c
/* include/net/tcp.h，tcp_congestion_ops 节选 */
struct tcp_congestion_ops {
    struct list_head list;
    u32 key;
    u32 flags;
    void (*init)(struct sock *sk);
    void (*ssthresh)(struct sock *sk);
    void (*cong_avoid)(struct sock *sk, u32 ack, u32 acked);
    void (*set_state)(struct sock *sk, u8 new_state);
    void (*cwnd_event)(struct sock *sk, enum tcp_ca_event ev);
    u32 (*undo_cwnd)(struct sock *sk);
    const char *name;
};
```

从这张表可以看到，算法只负责窗口在慢启动、拥塞避免、丢包恢复之间的演化策略，什么时候进入恢复、什么时候把包放进重传队列仍由 `tcp_input.c` 与 `tcp_output.c` 的主流程决定，`getsockopt(TCP_CONGESTION)` 与 `setsockopt(TCP_CONGESTION)` 可以在连接级别查看与切换算法，`tcp_available_congestion_control` 列出了当前内核编译进来的算法，调优时先确认模块存在再谈算法差异。

拥塞窗口只是发送窗口的一半，另一半是接收端在 TCP 头里通告的接收窗口 `snd_wnd`，发送端实际能发出的在途数据量取 `snd_cwnd` 与 `snd_wnd` 的较小值，接收窗口由接收缓冲区剩余空间决定，拥塞窗口由网络路径的承载能力决定，**滑动窗口是接收端通告能力、发送端决定胆量的双向约束**。

TCP 头里的窗口字段只有 16 位，最大只能通告 65535 字节，在带宽时延积很大的链路上这个上限远远不够，窗口缩放选项在三次握手时协商一个移位因子，把实际窗口放大到 16 位乘以 2 的幂，Linux 默认开启 `tcp_window_scaling`，因子只在握手时交换，连接建立后不能更改，因为接收窗口的映射关系已经确定。

接收端暂时没有空间时会把通告窗口收到零，发送端停止发送数据，但连接不能死锁，发送方启动零窗口探测定时器，定期发送一个字节的探测报文询问接收窗口是否恢复，探测间隔从较短的值开始退避，收到非零窗口后恢复发送，这个机制对应 `ICSK_TIME_PROBE0` 与 `tcp_probe0_when()`。

延迟确认定时器负责减少纯 ACK 的数量，接收方收到数据后通常不会立刻回 ACK，而是等待一小段时间看是否有反向数据可以捎带确认，Linux 的延迟确认窗口通常在 40 毫秒到 200 毫秒之间动态调整，连续收到两个以上报文或检测到乱序时会进入快速确认模式，立刻发送 ACK。

延迟确认与发送端的 Nagle 算法经常被放在一起讨论，接收方把 ACK 推迟，发送方就可能在等 ACK 的过程中少发一个小包，两个机制叠加时交互式应用的短请求可能被拖到几十毫秒，`TCP_QUICKACK` 可以在单次接收上临时进入快速确认模式，`TCP_NODELAY` 则关闭发送端的攒批，这些开关的取舍与 Nagle、CORK 的配合会在 TCP 性能调优里展开。

keepalive 定时器默认不启用，应用调用 `setsockopt(SO_KEEPALIVE)` 后才生效，默认空闲 7200 秒后开始探测，间隔 75 秒，连续 9 次没有响应就判定对端失联，这组参数对应 `tcp_keepalive_time`、`tcp_keepalive_intvl` 与 `tcp_keepalive_probes`，实际部署里它往往来不及发现中间盒的 NAT 老化，所以长连接服务通常自己实现应用层心跳。

发送队列里的每个 skb 在 `cb` 里记录着自己的序号区间与标志，`tcp_transmit_skb()` 会把这些信息写入 `TCP_SKB_CB(skb)->seq`、`end_seq` 与 `tcp_flags`，收到 ACK 后 `tcp_ack()` 推进 `snd_una` 并调用 `tcp_clean_rtx_queue()` 释放已经确认的 skb，超时或快速重传时 `tcp_retransmit_skb()` 直接从 `sk_write_queue` 取出原来的 skb 重发，不需要重新拷贝载荷，这就是前面说重传便宜的原因。

把这些计时与重传路径放在一张图上，可以看到 ACK、重复 ACK 与定时器怎样共同推动同一条连接。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["tcp_sendmsg 写入 sk_write_queue"] --> B["tcp_transmit_skb 发送并记录序号"]
    B --> C{"收到 ACK？"}
    C -->|"是"| D["tcp_clean_rtx_queue 释放 skb 与内存"]
    C -->|"重复 ACK 达到阈值"| E["快速重传：按 SACK 只补缺口"]
    C -->|"RTO 到期"| F["超时重传：指数退避并收缩 cwnd"]
    E --> G["快速恢复：cwnd 减半"]
    F --> H["进入慢启动：cwnd 回到起点"]
    D --> I["sk_write_space 唤醒等待的写者"]
```

如上图所示，ACK 是正常路径的释放信号，重复 ACK 与 RTO 是两条异常恢复路径，两者最终都会回到发送窗口的调整与写者的唤醒，**重传机制维护的是整条连接可信的发送进度**。

这些机制都有对应的观测计数器，`nstat -az | grep -E 'TcpRetransSegs|TcpExtTCPLostRetransmit|TcpExtTCPSACKRecovery'` 可以看到重传、丢重传与 SACK 恢复的次数，`ss -tni` 能读出每条连接的 `cwnd`、`rtt`、`retrans` 与窗口，关于拥塞控制算法与参数调优的完整方法，我在 [[Linux/网络协议栈与套接字/06 TCP 性能调优——拥塞控制、Nagle 与缓冲区优化|TCP 性能调优]] 那一篇里继续展开。

## GRO 与 GSO：把每包固定成本摊薄的两个方向

协议栈处理每个包都有一套固定成本，包括 skb 分配与释放、校验和计算、路由查询、协议分派、软中断与队列操作，当报文很小而速率很高时，这些固定成本会先于带宽把 CPU 吃满，GRO 与 GSO 要解决的就是这个问题。

GSO 是发送方向的聚合思路，内核在把数据交给网卡之前，允许一个 skb 携带超过单个 MSS 的数据，并用 `skb_shinfo(skb)->gso_size` 记录每一段的目标大小、用 `gso_type` 记录协议类型，TCP 在 `tcp_sendmsg_locked()` 里会结合 `sk_gso_max_size` 与 `mss_cache` 计算 `size_goal`，尽量把同一个写请求填进更大的 skb。

这样的 skb 从 TCP 一路送到 IP 与驱动时，协议栈只需要处理一次头部与路由，到了出口，如果网卡支持 TSO，驱动会把 GSO 描述交给硬件，由网卡在发送时按 `gso_size` 切分成线上报文；如果网卡不支持，`validate_xmit_skb()` 会在进入驱动前调用 `skb_gso_segment()` 在软件里完成切分，然后再逐段发送。

GSO 包的大小上限由 `GSO_MAX_SIZE` 与设备自己的 `gso_max_size` 共同约束，TCP 通过 `sk_gso_max_size` 读取设备的限额，`tcp_tso_autosize()` 结合拥塞窗口与 pacing 状态决定一次发送多少段，`netif_skb_features()` 则把设备不支持的特性从 features 里剔除，让软件分段在正确的层发生，这样一套判断既能让支持 TSO 的网卡吃到红利，也不会把不兼容的包硬塞给驱动。

```c
/* net/core/dev.c，validate_xmit_skb 的简化示意 */
struct sk_buff *validate_xmit_skb(struct sk_buff *skb, struct net_device *dev, bool *again)
{
    netdev_features_t features = netif_skb_features(skb);
    if (netif_needs_gso(skb, features))
        skb = skb_gso_segment(skb, features);
    return skb;
}
```

这段代码里最关键的是 `netif_needs_gso()`，它同时看 skb 是否带 GSO 标记与设备是否支持对应的分段能力，返回真时说明必须在软件里切分，切分后的 skb 链表再逐段进入驱动，如果没有这一步，把超大 skb 直接交给只认识 MTU 的驱动就会导致发送失败或包被截断。

GRO 是接收方向的镜像，NAPI 轮询收到一批帧后调用 `napi_gro_receive()`，`dev_gro_receive()` 会按协议类型依次回调 `inet_gro_receive()` 与 `tcp4_gro_receive()`，如果新收到的段与 GRO 链表里的包属于同一条流、序号连续且标志位兼容，就把它挂到 `frag_list` 上合并成一个更大的 skb。

GRO 合并有明确的条件，四元组必须一致、TCP 序号必须首尾相接、不能有 RST 或 SYN 这类会改变连接语义的标志、合并后的长度不能超过设备或内核配置的上限，`gro_max_size` 可以通过 sysctl 调整，合并后的 skb 在 `napi_gro_complete()` 里才真正交给 `netif_receive_skb()`，从而让 IP 与 TCP 只处理一次聚合后的大包。

为了让 GRO 的收益不被逐包上送抵消，内核还会用 `gro_normal_batch` 把多个完成的 skb 批量交给协议栈，减少函数调用与缓存抖动；在 `ethtool -S` 里可以看到 GRO 与 TSO 相关的硬件统计，而 `ethtool -k` 能看到当前设备打开了哪些卸载特性。

GRO 发生在 NAPI 轮询的软中断上下文里，`napi_gro_complete()` 完成的包会被放进 `gro_normal` 批量链表，等积累到 `gro_normal_batch` 或轮询结束时再交给 `netif_receive_skb()`，这样既摊薄了合并与上送的固定成本，也让 IP 与 TCP 看到的是合并后的包，`net.core.gro_normal_batch` 可以调整这个批量大小，默认值通常为 8。

```bash
$ ethtool -k eth0 | grep -E 'tcp-segmentation-offload|generic-segmentation-offload|generic-receive-offload|tx-checksumming'
tcp-segmentation-offload: on
generic-segmentation-offload: on
generic-receive-offload: on
tx-checksumming: on
```

上面输出里的 `tcp-segmentation-offload` 表示网卡硬件支持 TSO，`generic-segmentation-offload` 是软件 GSO 的兜底能力，`generic-receive-offload` 对应接收方向的 GRO，把其中任何一项关掉都会改变分段或聚合发生的位置，适合做对照实验来确认性能问题出在协议栈还是硬件卸载。

GRO 与 GSO 是一对镜像，发送端用 GSO 把分段推迟到出口，接收端用 GRO 把合并提前到入口，两者都依赖 `skb_shared_info` 里的 GSO 字段与页片段链表，也都依赖校验和卸载把校验工作从 CPU 挪到网卡，**GRO 与 GSO 只是把分段与聚合的时机挪到了更便宜的层**。

它们与校验和卸载的关系也值得说清，发送端在 skb 上标记 `CHECKSUM_PARTIAL`，表示校验和尚未算完，由网卡在 DMA 发送时按伪首部与分段边界计算，接收端则通过 `CHECKSUM_UNNECESSARY` 之类的标记告诉协议栈校验已由硬件完成，如果校验和卸载与 GSO 特性不匹配，包可能在网卡或虚拟化层被丢弃。

这套机制在虚拟化与隧道场景里更容易出问题，veth、隧道设备或网卡驱动如果某些特性没有正确组合，可能出现 GSO 包到达不支持大包的设备、或者 GRO 合并后 MTU 与分片规则不一致的情况，排查时可以用 `ip -d link show` 看设备特性，用 `ethtool -k` 对照宿主机与虚拟设备的卸载开关，必要时临时关闭 GRO 或 GSO 做二分。

边界也要交代清楚，关闭 GRO 会让协议栈看到更多小包，某些延迟敏感或需要精确包边界的场景会主动关闭它，关闭 TSO 则会增加 CPU 分段成本但让抓包与中间盒看到标准的 MSS 报文，UDP 侧也有 GSO 与 GRO 的对应扩展，例如 `UDP_SEGMENT` 与 UDP GRO，这些特性让 QUIC 这类用户态协议也能享受批量发送与接收，但同样要求网卡与内核版本配合，关于 NAPI 轮询与软中断预算的完整路径，可以对照 [[Linux/网络协议栈与套接字/07 Linux 网络包的完整收发路径——软中断、NAPI 与 XDP|网络包的完整收发路径]]。

需要明确的是，GRO 与 GSO 改变的是内核内部与设备之间的包边界，不改变 TCP 在字节流上的确认与重传语义，应用读到的仍然是连续的字节流，`tcpdump` 看到的却可能是聚合前或分段后的不同形态，**观测前先确认自己站在哪一层**。

## 失效现场：中间盒、状态分布与协议栈观测

协议栈的机制再精巧，也建立在对网络路径的若干假设之上，真实网络里的中间盒、NAT、防火墙和负载均衡器经常用自己的状态模型理解连接，一旦它们的超时与 TCP 的定时器不一致，长连接就会在双方都以为正常的时候静默失效。

最常见的场景是 NAT 映射老化，连接长时间没有业务数据，中间盒回收了五元组映射，此后一端再发包时包会被丢弃，应用层看起来像是对端消失，而 TCP keepalive 默认两个小时才开始探测，远远晚于常见的 NAT 老化时间，所以网关与推送类服务通常实现自己的心跳协议。

握手阶段的问题则要看队列，`ss -lnt` 里监听 socket 的 `Recv-Q` 是当前已经完成握手、等待 `accept()` 取走的连接数，`Send-Q` 是 backlog 上限，如果 `Recv-Q` 长期贴近上限，新连接会溢出并触发 `ListenOverflows`，在开启 syncookies 时内核会用无状态方式撑过一段 SYN 洪峰，但应用取连接的速度才是真正的瓶颈。

状态分布是排障时最直接的线索，`ss -s` 给出各状态的总数，`ss -tan state time-wait` 可以列出 TIME_WAIT 明细，`ss -tan state close-wait` 可以定位没有关闭连接的应用，`ss -tan state syn-sent` 则常常指向网络不可达、对端无响应或防火墙丢包，**同样的「连不上」在不同状态下对应完全不同的根因，先看状态分布再看具体连接**。

`nstat -az` 与 `netstat -s` 提供协议栈的累计计数器，`TcpRetransSegs` 持续增长说明重传频繁，`TcpExtPruneCalled` 与 `TcpExtRcvCollapsed` 增长说明接收缓冲区压力大，`TcpExtListenOverflows` 增长说明 accept 队列溢出，`TcpExtTCPTimeWaitOverflow` 则说明 TIME_WAIT 条目触到了上限，这些计数器通常比单次抓包更能反映趋势。

TIME_WAIT 的治理要回到端口资源，默认的 `ip_local_port_range` 只有两万多个临时端口，短连接风暴时先耗尽的是端口而不是内存，扩大端口范围只能推迟耗尽，`tcp_tw_reuse` 在两端时间戳都可用时能复用出向 TIME_WAIT 端口，真正的解法还是连接池或者让短连接变成可复用的长连接。

```bash
$ sysctl net.ipv4.ip_local_port_range net.ipv4.tcp_tw_reuse
net.ipv4.ip_local_port_range = 32768	60999
net.ipv4.tcp_tw_reuse = 2
$ ss -s
Total: 412
TCP:   389 (estab 21, closed 351, orphaned 0, timewait 320)
$ nstat -az | grep -E 'TcpRetransSegs|TcpExtListenOverflows|TcpExtPruneCalled'
TcpRetransSegs                  1842                 0.0
TcpExtListenOverflows              0                 0.0
TcpExtPruneCalled                  0                 0.0
```

上面输出里 `ss -s` 的 `timewait 320` 与 `closed 351` 给出了连接状态的总体分布，`nstat` 的三行则分别对应重传、监听队列溢出与接收缓冲区裁剪，排查时可以先用 `ss -s` 判断整体形状，再针对异常状态用 `ss -tan state` 下钻到具体连接与进程。

抓包是最后一层证据，`tcpdump -nn -i eth0 tcp port 8080` 能按序号、确认号、窗口与标志位还原一次交互，SYN、SYN 与 ACK、ACK 与数据段在抓包里各占一行，`[S]`、`[S.]`、`[.]`、`[P.]` 这些标志位组合对应握手与数据传输，把抓包与 `ss` 状态、`nstat` 计数放在同一条时间线上，才能区分是网络丢包、中间盒拦截还是应用读取过慢。

```bash
$ tcpdump -nn -i eth0 tcp port 8080
14:32:01.882113 IP 10.0.0.9.52411 > 10.0.0.5.8080: Flags [S], seq 1234567890, win 64240
14:32:01.882138 IP 10.0.0.5.8080 > 10.0.0.9.52411: Flags [S.], seq 8877665544, ack 1234567891
14:32:01.882171 IP 10.0.0.9.52411 > 10.0.0.5.8080: Flags [.], ack 8877665545, win 65535
14:32:01.882302 IP 10.0.0.9.52411 > 10.0.0.5.8080: Flags [P.], seq 1:517, ack 1
```

上面四行依次对应 SYN、SYN 与 ACK、纯 ACK 以及一段携带数据的 PSH 报文，`tcpdump` 默认把相对序号显示成从 1 开始，`[S.]` 里的点号表示 ACK 位被同时置上，`ack` 比对方 `seq` 大一的解释则来自 SYN 本身占用一个序号这条规则，读懂这四行，前面讲的状态迁移就有了具体的报文对照。

如果包在本机抓到了却没有进入应用的 socket，用 `nft list ruleset` 与 `conntrack -S` 检查 `PRE_ROUTING` 与 `LOCAL_IN` 上的规则和连接跟踪表，往往比盯着应用日志更快找到丢包位置，而转发场景则要额外检查 `FORWARD` 链与路由配置，`conntrack -S` 里的 `insert_failed`、`drop` 与 `early_drop` 增长，能直接说明连接跟踪表是否已经逼近上限，`nf_conntrack_max` 与 `nf_conntrack_count` 则给出容量与当前占用。

更底层的丢包位置可以通过 `dropwatch` 或 `perf trace` 观察内核里的丢包函数，也可以用 eBPF 在 `kfree_skb` 上挂程序记录 skb 的协议、地址与丢包原因，这些工具与 `ss`、`nstat` 的分工是，后两者回答「丢了多少」与「连接停在哪个状态」，前者回答「包是在哪一个函数、因为什么原因被丢的」，完整的工具链我在 [[Linux/网络协议栈与套接字/09 网络性能诊断——从 ss 到 perf 与 eBPF 的全套工具链|网络性能诊断]] 那一篇里系统展开。

在虚拟化与容器环境里，协议栈的路径还会多出 veth、网桥、隧道与 netfilter 规则，`ip_early_demux`、GRO、TSO 这些优化在不同设备组合下的行为并不完全一致，遇到「宿主机抓包正常、容器里收不到」或者「小包吞吐异常低」的问题时，先从设备特性与钩子点入手，比反复调整 TCP 参数更接近根因。

版本差异也需要纳入判断，`tcp_tw_recycle` 在 4.12 中被移除，监听哈希表在较新内核里改成了 `lhash2`，RACK 与 TLP 等丢包检测机制是在 4.x 之后逐步加入的，`ip_early_demux` 与 GRO 的默认行为也随内核与设备特性变化，做故障分析或性能对比时，先确认内核版本与 `ethtool -k` 的输出，再谈参数调优。

把这一篇的机制收回到一句话，**排障的起点是把观测投影和产生它的机制对上号**。

## 总结

在今天这篇文章中，我为你详细讲解了 Linux TCP/IP 协议栈的内核实现，包括 `sk_buff` 的数据结构与生命周期、IP 层的分派与 netfilter 钩子、TCP 的连接查找与状态机、定时器与重传、拥塞控制与窗口机制，以及 GRO 与 GSO 如何改变收发两端的包边界。

我们从一块连续内存的四个指针出发，看到 skb 如何用 headroom、页片段、引用计数与控制块承载一个包的多层封装与多路共享，也看到 IP 层怎样通过 `inet_protos` 与五个钩子点完成分派，TCP 又怎样用 `tcp_hashinfo`、11 个状态与几组定时器把不可靠的 IP 交付变成可靠的字节流。

这些机制共同说明，**协议栈的性能与可靠性来自数据结构、状态机与定时器的分工**；理解了 skb 的所有权、连接状态的等待含义以及重传与窗口的触发条件，你再看 `ss` 与 `nstat` 的数字时，就能知道每一个变化对应内核里的哪一段代码，也能判断哪些现象来自协议本身、哪些现象来自中间盒或参数配置。

在下一篇文章中，我会走进承载这些状态的对象本体，讲解 [[Linux/网络协议栈与套接字/03 Socket 内核深度解析——struct sock、接收缓冲区与发送缓冲区|Socket 内核深度解析]]，看看 `struct sock` 的嵌套层次、收发缓冲区的 truesize 记账，以及阻塞与非阻塞在内核里的等待分岔。

## 参考资料

1. RFC 793, *Transmission Control Protocol*, IETF, 1981: https://www.rfc-editor.org/rfc/rfc793
2. RFC 6298, *Computing TCP's Retransmission Timer*, IETF, 2011: https://www.rfc-editor.org/rfc/rfc6298
3. RFC 2018, *TCP Selective Acknowledgment Options*, 与 RFC 2883, *An Extension to the Selective Acknowledgment (SACK) Option for TCP*, IETF: https://www.rfc-editor.org/rfc/rfc2018
4. RFC 7323, *TCP Extensions for High Performance*, IETF, 2014: https://www.rfc-editor.org/rfc/rfc7323
5. W. Richard Stevens, *TCP/IP Illustrated, Volume 1: The Protocols*, 2nd Edition, Addison-Wesley, 2011.
6. Christian Benvenuti, *Understanding Linux Network Internals*, O'Reilly Media, 2005.
7. Linux Kernel Documentation, *Networking*：`ip-sysctl.rst`、`scaling.rst`、`checksum-offloads.rst`、`segmentation-offloads.rst`: https://docs.kernel.org/networking/
8. Linux Kernel 源码：`include/linux/skbuff.h`、`net/ipv4/ip_input.c`、`net/ipv4/ip_output.c`、`net/ipv4/tcp_input.c`、`net/ipv4/tcp_output.c`、`net/ipv4/tcp_ipv4.c`、`net/ipv4/inet_hashtables.c`、`include/net/netfilter/nf_conntrack.h`: https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git
