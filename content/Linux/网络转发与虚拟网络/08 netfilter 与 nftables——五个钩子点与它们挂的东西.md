---
title: "08 netfilter 与 nftables——五个钩子点与它们挂的东西"
date: 2026-12-21
tags: [Linux, 网络, 内核, 故障排查]
keywords: [netfilter, nftables, iptables, NF_INET_PRE_ROUTING, hook, base chain, priority, conntrack, NAT, iptables-nft, nft_compat, br_netfilter, flowtable, XDP]
aliases: [netfilter 与 nftables, netfilter, nftables, 五钩子点, iptables 表与链, iptables-nft]
---

# 08 netfilter 与 nftables——五个钩子点与它们挂的东西

**摘要：**

在上一篇文章中，我们沿着 veth 把报文送出了容器，也留下了「报文离开接口之后由谁决定命运」这个问题没有回答。今天这篇文章就来讲 netfilter 与 nftables：netfilter 在 IPv4 与 IPv6 协议栈里埋下五个固定钩子，iptables 与 nftables 只是往这些点上挂规则的两种工具。我会先沿着一条报文进入本机、经过本机、由本机发出这三条路，标出 `PRE_ROUTING`、`LOCAL_IN`、`FORWARD`、`LOCAL_OUT`、`POST_ROUTING` 的先后位置，说明 `PRE_ROUTING` 为什么能改路由而 `POST_ROUTING` 的 SNAT 不影响路由，以及连接跟踪与 NAT 各自挂在哪一级优先级上。接着拆开 iptables 五张表、内建链与 `NF_IP_PRI_*` 数值的关系，再看 nftables 换掉的规则集模型、基链与常规链、集合、`accept` 与 `jump`/`goto` 的语义，最后落到规则规模、性能代价、eBPF 的位置和一套从计数出发的排查方法。读完之后，你应当能够解释改了 NAT 规则为什么老连接不变、本机访问 Service IP 为什么走 `OUTPUT`、以及 `iptables-legacy` 与 `nft` 混用时规则到底去了哪里。

## 报文的三条路与五个检查点

在上一篇 [[Linux/网络转发与虚拟网络/07 网络命名空间与 veth——造网络的最小零件|网络命名空间与 veth]] 里，我们从 `struct net` 一路讲到 veth 的两端，把报文从容器送进了宿主机，也留下了最后一段路没有展开。

报文离开接口之后会先进入 IP 层，由路由子系统决定它是发给本机、需要转发，还是由本机进程自己发出，而 netfilter 正是在这条路上预埋回调的框架，名字来自 1998 年 Rusty Russell 发起的项目，两年多后随 Linux 2.4 进入主线。

这个框架只规定「在哪儿拦」，不规定「拦下来用什么规则」，iptables 与 nftables 都是往这批固定位置挂规则的规则集工具，前者伴随 2.4 时代成长起来，后者在 Linux 3.13 合入主线。

今天在一台机器上同时看到 `iptable_nat` 模块和 `nft list ruleset` 的输出并不矛盾，因为钩子基础设施、连接跟踪、NAT 引擎、日志与用户态队列都由 netfilter 提供，两代工具各自往同一批钩子上注册处理函数，**钩子点属于内核，表与链属于工具**。

对 IPv4 与 IPv6 协议栈来说，这样的钩子有五个，名字定义在 `include/uapi/linux/netfilter.h` 里，顺序固定为 `NF_INET_PRE_ROUTING`、`NF_INET_LOCAL_IN`、`NF_INET_FORWARD`、`NF_INET_LOCAL_OUT` 与 `NF_INET_POST_ROUTING`。

理解五个位置最快的方式不是背名字，而是先把报文按去向分成三类，再补上本机发给本机这一类，因为不同路径经过的钩子组合完全不同。

| 报文去向 | 依次经过的钩子 | 典型场景 |
| :--- | :--- | :--- |
| 发往本机 | `PRE_ROUTING` → `LOCAL_IN` | 登录宿主机、访问本机监听端口 |
| 经过本机转发 | `PRE_ROUTING` → `FORWARD` → `POST_ROUTING` | 路由网关、容器跨主机、NAT 出口 |
| 由本机发出 | `LOCAL_OUT` → `POST_ROUTING` | 本机进程访问外部地址 |
| 本机发给本机 | `LOCAL_OUT` → `POST_ROUTING` → `lo` → `PRE_ROUTING` → `LOCAL_IN` | 本机访问自身地址、回环 Service |

第一类报文从网卡进入 `ip_rcv()`，在 `net/ipv4/ip_input.c` 里先挂上 `PRE_ROUTING` 钩子，钩子链跑完才进入 `ip_rcv_finish()` 做路由查找，查到目的地址属于本机就走 `ip_local_deliver()` 的 `LOCAL_IN`，最后交给 socket。

路由查找发生在 `ip_rcv_finish()` 里，它调用 `ip_rcv_finish_core()`，先尝试 early demux，命中已有 socket 时可以把路由结果直接挂到 `skb` 上，再由 `dst_input()` 把包交给本地交付或转发路径；无论走哪条分支，`PRE_ROUTING` 的钩子链都在这之前跑完，所以钩子里改掉的目的地址一定会被后续查路看见。

第二类报文同样先过 `PRE_ROUTING`，路由查找发现目的地址不在本机，且 `net.ipv4.ip_forward` 为 1，于是进入 `ip_forward()` 的 `FORWARD` 钩子，选好下一跳后再由 `ip_output()` 挂上 `POST_ROUTING` 发出。

第三类报文由本机进程的 socket 发出，路由通常已经在 `ip_route_output_flow()` 里选好，随后经过 `LOCAL_OUT` 与 `POST_ROUTING` 两个钩子离开网卡，它不经过 `PRE_ROUTING`、`LOCAL_IN` 与 `FORWARD`。

第四类容易被忽略，本机进程访问自己的地址时，报文先走 `LOCAL_OUT` 与 `POST_ROUTING`，发现目的地在本地后从 `lo` 回环，再以同一个包重新走一遍 `PRE_ROUTING` 与 `LOCAL_IN`，所以 `iptables` 手册专门提醒回环流量会同时经过 `INPUT` 与 `OUTPUT`。

这几个函数里真正把钩子接进协议栈的是 `NF_HOOK` 宏，调用点在 `ip_input.c` 与 `ip_output.c` 中清晰可见，省略掉错误处理后主干大致如下。

```c
/* net/ipv4/ip_input.c，大幅简化示意 */
int ip_rcv(struct sk_buff *skb, struct net_device *dev, struct packet_type *pt,
           struct net_device *orig_dev)
{
    /* ... 长度校验与 ptype 处理 ... */
    return NF_HOOK(NFPROTO_IPV4, NF_INET_PRE_ROUTING, dev_net(dev), NULL,
                   skb, dev, NULL, ip_rcv_finish);   /* 钩子跑完才进 ip_rcv_finish */
}

/* net/ipv4/ip_output.c，本机发出的包 */
int __ip_local_out(struct net *net, struct sock *sk, struct sk_buff *skb)
{
    /* ... 填总长度与首部校验和 ... */
    return nf_hook(NFPROTO_IPV4, NF_INET_LOCAL_OUT, net, sk, skb,
                   NULL, skb_dst(skb)->dev, dst_output);
}
```

`ip_rcv()` 把 `PRE_ROUTING` 挂在 `ip_rcv_finish` 之前，`__ip_local_out()` 把 `LOCAL_OUT` 挂在 `dst_output` 之前，`ip_output()` 再把 `POST_ROUTING` 挂在 `ip_finish_output` 之前，钩子的先后就是函数调用链的先后，不需要靠记忆去猜。

这四条路径里真正决定规则能不能生效的，是每个钩子相对路由判决的位置，`PRE_ROUTING` 在 `ip_rcv_finish()` 查 FIB 之前，而 `FORWARD`、`LOCAL_IN`、`POST_ROUTING` 都在查完之后。

先看 `PRE_ROUTING`：一个目的地址是 `203.0.113.5:80` 的包进来后被 DNAT 成 `10.0.0.10:80`，紧接着的 `ip_rcv_finish()` 会按新地址查路由表，于是包被送进 `FORWARD`，而 `FORWARD` 链里看到的目的地址已经是 `10.0.0.10`。

这就解释了两件事：为什么 `FORWARD` 的放行规则要按 DNAT 之后的地址写，以及为什么 DNAT 目标不可达时的现象是「包进来了却出不去」，而不是「DNAT 没生效」，因为 `nat` 表 `PREROUTING` 的计数在涨，说明转换已经发生，丢包发生在后面的 `FORWARD`。

路由决策的细节可以对照 [[Linux/网络转发与虚拟网络/05 路由表与转发决策——FIB、最长前缀与 ip route get|路由表与转发决策]] 一起看，而 `mangle` 表改 `fwmark` 再交给策略路由的配合，则属于 [[Linux/网络转发与虚拟网络/06 策略路由与多路由表——rule 与 table 什么时候才用得上|策略路由与多路由表]] 的范围，这里只需要记住一个判据：**能改路由的是挂在判决之前或能触发重路由的动作，不是某个表名**。

再看 `POST_ROUTING`：此时目的地址早已决定下一跳与出接口，SNAT 改的是源地址，源地址在路由选择里通常只用于挑选 `src`，选完就不再回头，所以 SNAT 不会改变报文从哪块网卡出去，它改变的是回程报文该回到哪个地址。

SNAT 之后之所以还能把回程包改回内网地址，靠的不是反向的 NAT 规则，而是连接跟踪条目里记下的映射，而连接跟踪的确认动作恰好注册在 `POST_ROUTING` 的 `INT_MAX` 优先级上，也就是所有普通钩子都跑完之后。

这里顺带补一个分片的边界：连接跟踪需要在 `PRE_ROUTING` 看到完整四层首部，所以 IPv4 分片重组注册在 `NF_IP_PRI_CONNTRACK_DEFRAG`（−400），比 `raw` 与连接跟踪都早，`NF_IP_PRI_RAW_BEFORE_DEFRAG`（−450）的存在则是给需要在重组之前就丢弃分片的规则留的位置，规则挂在错误的优先级上会看到被重组过的包，匹配四层字段时容易得出错误结论。

`LOCAL_OUT` 有一个经常被说错的细节：本机发出报文的路由在进入这个钩子之前往往已经由 socket 选好，所以 `OUTPUT` 链里的 DNAT 必须调用 `ip_route_me_harder()` 重新查一遍路由，这个动作在 `net/netfilter/nf_nat_proto.c` 的 `nf_nat_ipv4_local_fn()` 里完成。

相比之下 `PRE_ROUTING` 的 DNAT 不需要额外补救，因为路由查找本来就还没发生，**一个改目的地址的动作放在哪，决定了它是顺着路由走还是逼着内核重新选路**。

把连接跟踪与 NAT 的挂点放进优先级序列，五个钩子上的执行顺序就清楚了：`PRE_ROUTING` 上分片重组在 `-400`，`raw` 在 `-300`，连接跟踪在 `-200`，`mangle` 在 `-150`，目的 NAT 在 `-100`；`POST_ROUTING` 上 `mangle` 在 `-150`，源 NAT 在 `100`，连接跟踪确认在 `INT_MAX`。

连接跟踪在 `PRE_ROUTING` 与 `LOCAL_OUT` 的 `-200` 处建条目，在 `POST_ROUTING` 与 `LOCAL_IN` 的 `INT_MAX` 处确认并写入哈希表，所以一个首包在 `FORWARD` 被丢弃时，表里不会留下任何条目，这也是排查时经常看不到新建连接的原因。

这些钩子由 `net/netfilter/core.c` 里的 `nf_hook_slow()` 遍历执行，每个钩子持有按优先级排好序的 `struct nf_hook_entries`，钩子函数返回 `NF_ACCEPT`、`NF_DROP`、`NF_STOLEN`、`NF_QUEUE` 或 `NF_REPEAT` 这样的判决，框架据此继续、丢弃、接管或把包交给用户态。

这几个返回值的语义值得分开记：`NF_ACCEPT` 表示本钩子放行，继续跑同钩子剩余项或回到协议栈；`NF_DROP` 立即丢弃；`NF_STOLEN` 表示钩子把 `skb` 收走，协议栈不再碰它；`NF_QUEUE` 把包交给 `nfnetlink_queue` 注册的用户态队列，由 `iptables -j NFQUEUE` 或 nftables 的 `queue` 语句使用，用户态没有监听者时默认行为是丢包，除非规则显式加上 `--queue-bypass`；`NF_REPEAT` 则让框架重新调用当前钩子，用错会造成循环。

除了这五个经典钩子，内核后来还加了更早或更晚的入口：`ingress` 钩子挂在设备收包之后、`PRE_ROUTING` 之前，`netdev` 家族从 Linux 4.2 起支持，`inet` 家族从 Linux 5.10 起支持，`egress` 钩子则从 Linux 5.16 起在 `netdev` 家族提供。

它们必须绑定具体设备，少了 `device` 参数 `nft` 会直接报错，而且 `ingress` 看到的是分片重组之前的包，匹配 `udp dport` 这类四层字段只对首片或未分片包有效，所以它适合做早期丢弃与分流，不适合替代完整的四层过滤。

`ingress` 钩子在 nftables 里对应 `netdev` 家族的 `ingress` 钩子，包还没有进入 IP 层、没有 `sk_buff` 级别的路由信息，因此这里不能匹配 `ct state`，也不能做依赖路由判决的动作；如果你的目标是做四层过滤或 NAT，仍然应该回到五个经典钩子上，把这个早期入口当成额外的防线而不是主规则集。

从内核常量看，`NF_INET_INGRESS` 排在五个经典钩子之后，它是后来加进 `enum nf_inet_hooks` 的枚举成员，不改变 `NF_INET_PRE_ROUTING` 到 `NF_INET_POST_ROUTING` 的编号次序；`egress` 则没有复用这组枚举，而是通过设备侧的 `nf_hook_egress` 回调实现，做源码分析时不要拿同一个数组去套所有入口。

下面这张图把三条主路径、五个钩子与路由判决的相对位置画在一起，虚线是 `lo` 回环那一段。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    N["网卡收包<br/>ip_rcv"] --> P["PRE_ROUTING<br/>优先级 -300 到 -100"]
    P --> D{"ip_rcv_finish 查 FIB"}
    D -->|"目的地址属于本机"| L["LOCAL_IN<br/>mangle、nat、filter、security"]
    D -->|"他机地址且 ip_forward=1"| F["FORWARD<br/>mangle、filter、security"]
    D -->|"他机地址但未开转发"| X["丢弃<br/>IpInAddrErrors"]
    L --> S["上送 socket<br/>末尾 INT_MAX 确认连接"]
    O["本机进程 socket"] --> R{"ip_route_output_flow<br/>先选路由"}
    R --> LO["LOCAL_OUT<br/>raw、conntrack、mangle、nat、filter"]
    LO --> Q["POST_ROUTING<br/>mangle、nat 源改写、确认"]
    F --> Q
    Q --> W["出网卡"]
    Q -.->|"目的地址在本机：lo 回环"| P

    classDef hook fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef route fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef drop fill:#44475a,stroke:#ff5555,color:#f8f8f2
    class P,L,F,LO,Q hook
    class D,R route
    class X drop
```

如上图所示，五个钩子像五个闸口卡在协议栈的固定位置，报文先去哪个闸口由路由判决决定，而每个闸口里能改什么、改完之后谁看得见，又由它相对路由判决的位置决定。

## iptables 的五张表如何挂在钩子上

理解了钩子的位置，再看 iptables 的五张表就有了参照系：表不是内核里的检查点，而是按功能切分的规则集合，每张表在加载时挑选一个或几个钩子，把自己的链挂上去。

这几张表不是一次设计齐的，`filter` 最早出现，负责放行与丢弃，挂在 `INPUT`、`FORWARD` 与 `OUTPUT` 三条内建链上；`nat` 紧随其后，把地址改写从包过滤里拆出来；`mangle` 用来改 TTL、TOS 与 `mark`，在 2.4.17 时只有 `PREROUTING` 与 `OUTPUT` 两条链，2.4.18 之后补齐到五个点。

`raw` 是为了给连接跟踪留一个豁免窗口而补上的，它的优先级比连接跟踪更高，能在查表之前决定这个包不要跟踪；`security` 服务于 SELinux 一类的强制访问控制，排在 `filter` 之后，先让自主访问控制生效，再让安全标记参与判定。

这几张表与钩子的关系可以收拢成一张表，行是表，列里写清楚它挂在哪几条链上以及在这些链上的优先级。

| 表 | 挂载的钩子与链 | 优先级 |
| :--- | :--- | ---: |
| `raw` | `PREROUTING`、`OUTPUT` | −300 |
| `mangle` | `PREROUTING`、`INPUT`、`FORWARD`、`OUTPUT`、`POSTROUTING` | −150 |
| `nat`（目的改写） | `PREROUTING`、`INPUT`、`OUTPUT` | −100 |
| `filter` | `INPUT`、`FORWARD`、`OUTPUT` | 0 |
| `security` | `INPUT`、`FORWARD`、`OUTPUT` | 50 |
| `nat`（源改写） | `POSTROUTING` | 100 |

这张表里最容易被读漏的是 `nat` 出现了两行，同一张表注册了两次，`PREROUTING`、`INPUT`、`OUTPUT` 三条链挂在 −100 做目的地址改写，`POSTROUTING` 挂在 100 做源地址改写，所以「`nat` 表的优先级是多少」这个问题没有单一答案。

这些表在内核里分别对应独立的模块，`filter` 是 `net/ipv4/netfilter/iptable_filter.c`，`nat` 是 `iptable_nat.c`，`mangle` 是 `iptable_mangle.c`，`raw` 是 `iptable_raw.c`，`security` 是 `iptable_security.c`，而具体匹配条件与动作由 `xt_*` 扩展模块按需加载，`-m conntrack`、`-m comment`、`-j LOG` 这些写法在用户态看起来只是选项，落到内核里都要先把对应模块拉起来。

`nat` 的 `INPUT` 链比另外两条晚加入，它只处理发往本机且属于连接首包的流量，用途是把外部地址直接改成本机内部的某个地址；至于 `filter` 不挂在 `PREROUTING` 与 `POST_ROUTING` 上，所以「在 `PREROUTING` 里写 filter 规则」这种说法本身就不成立，那条钩子上根本没有 `filter` 的链。

优先级数值来自内核头文件 `include/uapi/linux/netfilter_ipv4.h` 里的 `NF_IP_PRI_*` 常量，iptables 各表注册时用的就是这批值，数值小的先执行，所以每个钩子上的真实顺序可以直接推出来。

在 `PRE_ROUTING` 上是分片重组 −400、`raw` −300、连接跟踪 −200、`mangle` −150、目的 NAT −100；在 `LOCAL_IN` 上是 `mangle` −150、目的 NAT −100、`filter` 0、`security` 50、最后连接跟踪确认；在 `FORWARD` 上是 `mangle` −150、`filter` 0、`security` 50。

在 `LOCAL_OUT` 上是 `raw` −300、连接跟踪 −200、`mangle` −150、目的 NAT −100、`filter` 0、`security` 50；在 `POST_ROUTING` 上是 `mangle` −150、源 NAT 100、`security` 225，最后是连接跟踪确认。

流传很广的口诀「raw → mangle → nat → filter → security」只在 `PREROUTING` 与 `LOCAL_OUT` 两个钩子上成立，到了 `POST_ROUTING`，`nat` 的源改写排在 `mangle` 之后，**记内核里写死的数值比记人口相传的口诀可靠**。

表之间不存在「谁覆盖谁」的关系，它们是一条流水线：`mangle` 在 −150 改了 `mark` 或 TTL，后面的 `filter` 看到的就是改过的值；目的 NAT 在 −100 改了地址，`filter` 在 0 就按新地址匹配，`FORWARD` 里看到的也是新地址。

链分两种，内建链由表的模块创建，名字固定，挂在某个钩子上，并且带一个策略；自定义链用 `iptables -N` 创建，名字随意，**自定义链没有钩子也没有策略**，只能被别的链用 `-j` 或 `-g` 跳进去。

这个区别带来一个很高频的疏漏：建了自定义链、往里写了规则，却忘了在主链里跳它，于是这条链永远看不到包，计数器一直是 0，而 `iptables -L` 仍然会把它单独列出来，看起来像是已经生效。

`RETURN` 的行为也容易混淆，在内建链里命中 `RETURN` 会落到链尾由策略决定命运，在自定义链里命中 `RETURN` 则回到调用它的那条规则之后继续执行，而 `-g` 跳转结束后不会回到调用点，这些语义与 nftables 里的 `return`、`jump`、`goto` 是同一套思路。

策略与规则是两个层次的东西：策略只属于内建链，取值只有 `ACCEPT` 与 `DROP`，只在链里所有规则都走完且没有任何终止动作时生效；`-j DROP` 是一条普通规则，参与匹配、参与排序、有独立计数器，可以用 `-I` 插到任意位置，也可以用 `-D` 删除。

由此可以推出一个直接可用的结论：只要链里有一条 `ACCEPT` 命中，`policy DROP` 就没有机会生效，所以「`INPUT` 策略是 `DROP`」并不等于「所有包都被丢」；排查时链头的策略计数与行内的规则计数是两本账，把链头计数当成某条规则的计数是最常见的读数错误。

`filter` 之外的四张表也遵循同一套内建链规则，例如 `nat` 表的 `PREROUTING` 链末尾没有 `-j` 终止动作时会落到 `ACCEPT`，而 `mangle` 表对每个经过的包都跑一遍，`mark` 的用途是给后续的策略路由与 `tc` 提供依据，它不改变报文的任何字段，所以你在抓包里看不到它，只能在路由或 qdisc 的行为里看到间接效果。

计数器的显示口径也值得留意，`iptables -L -v` 默认会给包数与字节数加 `K`、`M`、`G` 后缀，做精确对比时要加 `-x`，否则两次读数可能因为四舍五入看起来一样；规则计数与策略计数要分开抄，跨时间点比较时还要确认中间有没有执行过 `-Z`。

讲到这里，`nat` 表最特殊的性质还没有正面解释：**`nat` 表只对连接的第一个包遍历规则**，后续包虽然也经过同一个钩子，却直接按连接跟踪条目里记好的映射改写，不再查你的规则。

机制上，连接跟踪在 `PRE_ROUTING` 的 −200 处先为这个包建条目并把状态标成 `NEW`，`nat` 在 −100 处检查 `nf_nat_initialized()`，发现这条连接还没有为这一方向做过转换，才去遍历 `nat` 表规则，命中后把「要改成什么」写入条目。

后续属于同一条连接的包到达时，`nf_nat_inet_fn()` 看到对应方向的 `IPS_NAT_DONE` 已经置位，就直接调用 `nf_nat_packet()` 按条目里的两个方向元组做改写，这个过程不经过规则集，所以你在 `nat` 表计数器上看到的数字反映的是新建连接数，而不是包数。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    A["首包到达 PREROUTING"] --> B["连接跟踪 -200<br/>建条目，状态 NEW"]
    B --> C["nat -100<br/>遍历 nat 表规则"]
    C --> D["nf_nat_setup_info<br/>写元组并置 NAT_DONE"]
    D --> E["路由判决<br/>按改写后地址"]
    E --> F["后续包到达同一钩子"]
    F --> G["nf_nat_inet_fn 读到 DONE<br/>直接按条目改写"]
    G --> H["不遍历规则<br/>nat 计数不增长"]
    C -.->|"规则里 -j DROP 可能终止首包"| H2["首包被丢<br/>条目未确认"]
    F -.->|"条目已被删除"| H3["首包重建<br/>重新查一次规则"]

    classDef first fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef later fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef warn fill:#44475a,stroke:#ff5555,color:#f8f8f2
    class A,B,C,D,E first
    class F,G,H later
    class H2,H3 warn
```

如上图所示，首包与后续包在同一个钩子上分叉，首包才承担规则匹配与转换方案计算，后续包只承担按记录改写，这个分叉直接决定了四个常见现象。

第一，改了 `nat` 规则不会影响已经建立的连接，因为老连接的映射早就写在条目里，规则集只决定将来的新连接；第二，想验证一条 NAT 规则是否生效，必须重新发起连接，拿旧连接反复测试是测不出结果的。

第三，被 `raw` 表 `NOTRACK` 标记过的流量没有连接跟踪条目，`nat` 没有地方存映射，所以 NAT 对它天然失效；第四，拿 `nat` 表做逐包过滤必然出错，它的设计职责是改写引擎，不是过滤器，要拦包请回到 `filter` 表或 nftables 的过滤链。

做状态匹配时，`-m conntrack --ctstate` 是较新的写法，`-m state --state` 是旧接口，两者背后都查同一个连接跟踪条目；`NEW` 覆盖新连接首包，`ESTABLISHED` 表示已经见过双向报文，`RELATED` 表示由已有连接派生出的流量或 ICMP 差错，`INVALID` 表示不属于任何已知连接且不符合协议状态机，`UNTRACKED` 表示被 `NOTRACK` 跳过。

实际写 NAT 规则时，`SNAT` 与 `MASQUERADE` 的差别也值得单独说清楚：`SNAT --to-source 198.51.100.7` 把源地址固定成某个值，适合出口地址静态不变的网关；`MASQUERADE` 在 `POST_ROUTING` 时读取出接口当前的地址，出口地址变化时不需要改规则，代价是每条新连接都要多做一次地址选择，而且它只能在出接口明确的 `POSTROUTING` 上使用。

```bash
# 固定公网地址做源改写
$ iptables -t nat -A POSTROUTING -s 192.168.10.0/24 -o eth0 -j SNAT --to-source 198.51.100.7

# 出口地址动态获取时用 MASQUERADE
$ iptables -t nat -A POSTROUTING -s 192.168.10.0/24 -o eth0 -j MASQUERADE

# 把去往 203.0.113.5:80 的包改到内网 10.0.0.10:8080
$ iptables -t nat -A PREROUTING -d 203.0.113.5 -p tcp --dport 80 -j DNAT --to-destination 10.0.0.10:8080
```

这三条命令分别对应源地址固定改写、源地址动态改写与目的地址改写，前两条只能放在 `POSTROUTING`，第三条放在 `PREROUTING` 与同样做目的改写的 `OUTPUT` 或 `INPUT` 上，目标写错行链时 `iptables` 会直接报错，因为对应表里没有那条内建链。

连接跟踪条目的结构、超时与表满行为，我在下一篇 [[Linux/网络转发与虚拟网络/09 conntrack——连接跟踪、NAT 与表满|conntrack]] 里会完整拆开，这里只需要记住「映射记在条目里，首包之后不再查规则」这个事实。

结构看不见就只能靠猜，所以把三条读规则的命令先固定下来，第一条看规则、计数器与策略，注意一定要加 `-v`，因为不加 `-v` 时端口、状态这些匹配条件会被抑制，打出来的规则看起来每条都长一个样。

```bash
$ iptables -t filter -L INPUT -n -v --line-numbers
Chain INPUT (policy ACCEPT 1234 packets, 98765 bytes)
num   pkts bytes target     prot opt in     out     source               destination
1       42  3024 ACCEPT     all  --  lo     *       0.0.0.0/0            0.0.0.0/0
2        0     0 DROP       tcp  --  *      *       0.0.0.0/0            0.0.0.0/0            tcp dpt:8080
```

这段输出里第一行是链头，括号里是策略与落到策略上的包数、字节数，第二行起每列依次是规则计数、动作、协议、选项、进出接口、源与目的，最后才附上 `tcp dpt:8080` 这类匹配条件，所以看到 `ACCEPT all` 就以为规则没写条件，往往只是没加 `-v`。

第二条看顺序用 `-S`，它输出的是 save 格式，也就是能把规则原样加回去的形式，顺序就是真实匹配顺序；第三条看整张表用 `iptables-save -t nat`，输出以 `*nat` 开头、`COMMIT` 结尾，适合做快照比对。

```bash
$ iptables -t filter -S INPUT
-P INPUT ACCEPT
-A INPUT -i lo -j ACCEPT
-A INPUT -p tcp --dport 8080 -j DROP

$ iptables-save -t nat
*nat
:PREROUTING ACCEPT [0:0]
:INPUT ACCEPT [0:0]
:OUTPUT ACCEPT [0:0]
:POSTROUTING ACCEPT [0:0]
COMMIT
```

`-S` 的输出从上到下就是匹配顺序，`-P` 是策略，`-A` 是追加出来的规则，用 `-I` 插进去的规则会排在更前面，判断「为什么这条规则没命中」时先看它在 `-S` 里的位置，比盯着 `-L` 的表格快得多。

`iptables-save` 的输出可以直接喂给 `iptables-restore`，也是排查「规则是不是被别的系统重写」最好的快照，`docker`、`kube-proxy`、`firewalld` 都会改这些表，比对两次快照的差异通常比逐条读规则更快定位是谁动的手。

这里再补两条容易忽略的命令语义：`iptables -F` 只清空链里的规则，不会删除自定义链，残留的自定义链要用 `iptables -X` 才能删掉；`iptables -Z` 把链与规则的计数器归零，在压测或变更前后对比计数时很有用，但它清掉的是观测基线，别在排障现场随手执行。

## nftables 换掉了什么

nftables 在 Linux 3.13 合入主线，它的定位不是「给 iptables 换一套语法」，而是换掉 netfilter 的包分类框架，钩子基础设施、连接跟踪、NAT 引擎、日志与队列全部保留，被替换的是规则怎么存、怎么匹配、怎么下发给内核这一层。

旧模型的问题集中在四处：每个协议族一套工具，`iptables` 管 IPv4、`ip6tables` 管 IPv6、`arptables` 管 ARP、`ebtables` 管网桥，双栈机器上规则集容易漂移；表与链的绑定写死在各表模块里，用不上的链也要加载；规则纯线性，几百个地址要写成几百条规则；更新规则要读全表、改一行、写回全表，并发写窗口里存在不一致，还要靠 `/run/xtables.lock` 加锁。

nftables 的应对是把规则集做成一个可编程的虚拟机：规则被编译成字节码在内核里执行，表退化成纯粹的组织容器，链由使用者显式创建并指定类型、钩子与优先级，表达式和集合让一条规则可以匹配多个值，整份规则集通过一次 netlink 事务原子替换。

这套层级分三层，地址族下的表是容器，里面放链、集合、映射与有状态对象；链是规则的容器，分基链与常规链两类；规则由表达式与语句组成，表达式负责匹配，语句负责给出判决或更新状态。

关键差别在链上：**只有基链带类型、钩子与优先级**，它是包进入规则集的入口，语法里写在一对花括号中；常规链不带这些属性，自己不接收任何流量，只能被 `jump` 或 `goto` 调用。

```bash
$ nft add table inet filter

# 基链：类型 filter、挂 input 钩子、优先级 0、默认策略 drop
$ nft 'add chain inet filter input { type filter hook input priority filter; policy drop; }'

# 常规链：没有花括号里的属性，自己不接收流量
$ nft add chain inet filter tcp_checks

$ nft add rule inet filter input iifname lo accept
$ nft add rule inet filter input ct state established,related accept
$ nft add rule inet filter input tcp dport 22 jump tcp_checks
```

这段配置先建了 `inet` 家族的表，再建一条挂在 `input` 钩子上的基链，策略设为 `drop`，随后用三条规则分别放行回环、已建立连接，并把 22 端口的包跳到不带钩子的常规链里继续检查。

与 iptables 的「先有表，表自带链，链自带钩子」相反，nftables 是「先有表，你自己造链，造的时候指定挂在哪」，表本身不影响求值，nft 手册明确说表只是组织规则集的概念，真正接收包的是挂到钩子上的基链。

把对象模型与包的求值路径画在一起，就能看清基链与常规链的分工。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    F["地址族<br/>ip、ip6、inet、arp、bridge、netdev"] --> T["表 table<br/>组织容器，不参与求值"]
    T --> B["基链 base chain<br/>type + hook + priority + policy"]
    T --> R["常规链 regular chain<br/>无钩子，只能被调用"]
    T --> S["集合 set、映射 map、vmap<br/>一条规则匹配多个值"]
    B --> RU["规则 rule<br/>表达式 + 语句"]
    R --> RU
    H["内核钩子<br/>prerouting、input、forward、output、postrouting"] --> B
    RU --> V{"verdict 判决"}
    V -->|"accept 或 drop"| END["结束当前链"]
    V -->|"jump"| R
    V -->|"goto"| R
    V -->|"return"| END

    classDef core fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef aux fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class B,R,S core
    class V,END,H aux
```

如上图所示，一条基链是钩子上的入口，规则里的表达式按从左到右求值，规则在同一条链里逐条执行，命中 `jump` 或 `goto` 才会进入常规链，常规链本身不接收任何直接到达的流量。

nftables 用一套工具覆盖多个地址族，`inet` 家族的表同时承载 IPv4 与 IPv6 的包，一条 `ct state established,related accept` 对两种协议同时生效，代价是匹配字段要分清作用域，`ip saddr` 只匹配 IPv4 包，`ip6 saddr` 只匹配 IPv6 包，不带前缀的 `udp dport` 对两者都生效。

其他几个家族各有边界：`arp` 只有 `input` 与 `output` 两个钩子，只能配 `filter` 类型；`bridge` 有五个钩子但没有连接跟踪集成，不能用 `ct` 匹配；`netdev` 只有 `ingress` 与 `egress`，而且必须绑定 `device`；`route` 类型只支持 `output` 钩子。

优先级在 nftables 里由每条基链自己声明，数值小的先执行，数值相同时顺序未定义，既可以写整数，也可以用 `raw`、`mangle`、`dstnat`、`filter`、`security`、`srcnat` 这些关键字，关键字便利从 nftables 0.9.6 起提供。

`nat` 类型链的优先级不能低于 −200，因为连接跟踪注册在 −200，NAT 必须排在它之后；`bridge` 家族里几个关键字的数值与其他家族不同，跨家族比对优先级时不能直接照搬；关键字还能带偏移，`priority filter - 5` 等价于 −5，`nft list ruleset` 会把接近标准值的数还原成这种形式。

把 iptables 的 `DNAT` 与 `SNAT` 换成 nftables 语法，写法会变成下面这样，`dnat to` 与 `snat to` 分别是目的改写与源改写语句，`type nat` 的基链自己声明挂在哪条钩子上。

```bash
$ nft add table inet nat
$ nft 'add chain inet nat prerouting { type nat hook prerouting priority dstnat; policy accept; }'
$ nft add rule inet nat prerouting tcp dport 80 dnat to 10.0.0.10:8080

$ nft 'add chain inet nat postrouting { type nat hook postrouting priority srcnat; policy accept; }'
$ nft add rule inet nat postrouting oifname "eth0" snat to 198.51.100.7

$ nft list chain inet nat prerouting
table inet nat {
    chain prerouting {
        type nat hook prerouting priority dstnat; policy accept;
        tcp dport 80 dnat to 10.0.0.10:8080
    }
}
```

上面这份输出里可以看到 `type`、`hook`、`priority`、`policy` 全部写在基链的花括号内，规则体只有 `tcp dport 80 dnat to ...` 这样一句，没有 `-t nat -A PREROUTING -j DNAT --to-destination` 那么长的目标参数，转换地址直接写在语句里。

除了 `filter` 与 `nat`，nftables 还有 `route` 类型的链，它只在 `output` 钩子上可用，语义与过滤链相近，区别在于规则里修改 `mark` 或 `dscp` 之后内核会重新做一次路由查找，适合按标记把本机发出的流量引到另一张路由表或隧道上。

规则求值的语义里有两处最容易踩坑，第一处是 `accept` 不是终局：同一钩子上可以挂多条基链，**`accept` 只结束当前链，包还会进入同钩子上下一条优先级的链**，如果后面那条链的策略是 `drop` 或者规则匹配了 `drop`，包最终仍会被丢。

这与 iptables 里 `filter` 表 `ACCEPT` 之后 `security` 表仍可 `DROP` 是同构的，只不过在 nftables 里同钩子的多条链由你自己创建，在 iptables 里是内核规定好的表顺序；`drop` 则是立即生效的终局判决，后面的链再也看不到这个包。

第二处是 `jump` 与 `goto` 的差别，`jump` 进入常规链处理完会回到调用它的那条规则之后继续匹配，`goto` 进入常规链后不再回跳，链走完直接落到最外层基链的策略上，在默认拒绝的规则集里把 `jump` 换成 `goto` 可能把原本放行的流量全部丢掉。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph JUMP["jump 路径"]
        direction LR
        J1["基链第 1 条规则<br/>jump tcp_checks"] --> J2["常规链处理"] --> J3["回到基链<br/>继续第 2 条规则"]
    end
    subgraph GOTO["goto 路径"]
        direction LR
        G1["基链第 1 条规则<br/>goto tcp_checks"] --> G2["常规链处理"] --> G3["不回跳<br/>落到基链 policy"]
    end
    subgraph ACC["两条基链同钩子"]
        direction LR
        A1["priority 0 基链<br/>命中 accept"] --> A2["只结束当前链"] --> A3["priority 1 基链<br/>仍可 drop"]
    end

    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2
    class J1,J2,J3,A1,A2 ok
    class G1,G2,G3,A3 bad
```

如上图所示，`jump` 与 `goto` 只在「是否回到调用点」上有差别，`accept` 与 `drop` 的差别则在于是否允许同钩子的后续基链继续参与判定，写规则集时把这两组语义分开记，比背语法更不容易出错。

规则里的集合式匹配是 nftables 改变表达能力的另一处，匿名集合把多个值写死在规则里，命名集合可以随时增删元素，映射与 `vmap` 能按值直接分支到不同判决或不同链。

```bash
# 匿名集合：一条规则覆盖三个端口
$ nft add rule inet filter input tcp dport { 22, 443, 8443 } accept

# 命名集合：IP 名单可以随时增删元素
$ nft add set inet filter trusted { type ipv4_addr; flags interval; }
$ nft add element inet filter trusted { 10.0.0.0/8, 192.168.0.0/16 }
$ nft add rule inet filter input ip saddr @trusted accept

# verdict map：一条规则按源地址分支到不同动作
$ nft add rule inet filter input ip saddr vmap { 10.1.1.1 : accept, 10.1.1.2 : drop }
```

这些集合在内核里用哈希表或红黑树存储，查找代价通常不随元素个数线性增长，而 iptables 里等价的写法要么是 N 条规则、要么引入 `ipset` 这个外挂模块，这也是 nftables 在地址名单类场景里更有优势的原因。

集合不是免费的，`interval` 与 `dynamic` 两个标志互斥，前者要求元素是区间且不能从包路径插入，后者要求能从包路径增删且不能存区间；带 `timeout` 的集合需要垃圾回收，`gc-interval` 调大回收不及时，调小则回收开销上升，规则集变大之后可以用 `nft -c -o` 在下发前检查并给出优化建议。

连接跟踪豁免在 nftables 里也有对应写法，`notrack` 语句只有在连接跟踪之前求值才有效，所以它所在的链必须声明 `priority raw` 或更小的优先级，通常挂在 `prerouting` 与 `output` 两个钩子上。

```bash
$ nft 'add chain inet filter raw { type filter hook prerouting priority raw; policy accept; }'
$ nft add rule inet filter raw udp dport 53 notrack
$ nft add rule inet filter raw tcp dport 22 notrack
```

这两条规则让 53 端口的 UDP 与 22 端口的 TCP 在连接跟踪建条目之前就被排除，后续任何依赖 `ct state` 的规则对它们都匹配不上，做完之后再想按状态放行回程包已经没有依据，所以 `notrack` 只适合明确不需要 NAT 与状态判定的流量。

从 iptables 1.8 起，发行版通常同时提供 `iptables-legacy` 与 `iptables-nft` 两套二进制，前者走老的 `getsockopt`/`setsockopt` 接口，每个表一个内核模块；后者走 nftables 的 netlink 接口，通过 `nft_compat` 模块把 iptables 规则翻译成 nftables 的表达式。

`iptables -V` 的输出末尾会显示 `(legacy)` 或 `(nf_tables)`，这是判断当前二进制走哪套后端最直接的办法；`xtables-nft(8)` 手册把定位说得很清楚，这套工具的用途是让管理员用 iptables 原生语法管理 nf_tables 后端，顺带拿到原子更新、`-w` 变成空操作与 `xtables-monitor` 这些好处。

但它也带来两个坑，第一个坑是两套后端混用，`iptables-legacy` 与 `iptables-nft` 管理的是内核里两套互不可见的后端，`iptables-legacy -L` 看不到 nft 生成的规则，`nft list ruleset` 也未必能看到 legacy 的表，两套规则却都真实生效，而且往往落在同一个钩子与同一个优先级上，顺序未定义。

第二个坑是 `nft list ruleset` 里那些看起来「自己没建过」的表，一台新机器第一次跑 `iptables-nft -L`，内核里就会出现 `table ip filter`，里面是 `INPUT`、`FORWARD`、`OUTPUT` 三条链，它们是兼容层为了承载 iptables 语义按需创建的，用 `nft` 直接往这张表里加规则会让兼容层的视图错乱。

迁移时可以把整份 iptables 规则转成 nft 语法再人工核对，`iptables-legacy-save | iptables-restore-translate -f -` 能给出整份翻译结果，`iptables-translate` 适合逐条看单条规则的翻译，尤其是带 `-m comment`、`-m set`、`-m physdev` 这些在 nft 里没有一一对应物的模块，翻译结果只能作为草稿，不能不经核对就整体下发。

相比之下，原生 nftables 规则集的下发更适合用文件加 `nft -f`，整个文件在 netlink 层组成一批事务，任意一条命令解析或求值失败都会让这批操作回滚，不会出现 iptables 旧后端那种「读全表、改一行、写回全表」中途失败留下的半套规则。

日常修改规则时用 `nft -a list chain` 拿到每条规则的 `handle`，再用 `nft delete rule ... handle N` 精确删除某一条，比按整条规则文本匹配更可靠；批量改完再执行一次 `nft list ruleset` 保存为文件，回滚时直接 `nft -f` 旧文件即可恢复整份规则集。

```bash
$ readlink -f "$(command -v iptables)"
/usr/sbin/xtables-nft-multi
$ iptables -V
iptables v1.8.10 (nf_tables)
$ nft list tables
table ip filter
```

上面这组输出说明当前 `iptables` 命令指向 nft 兼容后端，同时 `nft` 也能看到由兼容层创建出来的 `table ip filter`，这时候正确的做法是换用 `iptables` 命令操作这张表，或者干脆把整台机器的规则迁移成纯 `nft` 规则集，而不是两套工具交替往里塞。

## 规则规模、集合与数据面分流

理解了语法与语义，接下来要回答的是规模问题：为什么规则一多，iptables 与 nftables 的表现会分道扬镳，以及 eBPF 出现之后 netfilter 到底还剩下什么位置。

iptables 的匹配模型很直白，一条链上的规则从前往后逐个比较，命中就执行动作，不命中就继续下一条，每个包都从链头开始走，最坏情况下要比较完整条链，一个钩子上挂了几张表就要走几遍。

在内核实现上，iptables 把整张表的规则编译成一块连续的内存，`net/ipv4/netfilter/ip_tables.c` 里的 `ipt_do_table()` 逐条解析规则项并做字段比较，匹配代价随规则数线性增长，所以规则从几十条涨到几百条时，单个包多出来的是几十到几百次字段比较，累计到百纳秒量级并不罕见。

nftables 经常被说成「非线性、查表 O(1)」，这个说法只对了一半，nft(8) 手册明确指出一条规则里的多个表达式仍然从左到右线性求值，同一条链里的规则仍然逐条求值，真正变快的是集合匹配、字节码执行与整份规则集的一次性下发。

换句话说，**nftables 并没有把整条链变成一次哈希查找，它做的是把「N 个值」从「N 条规则」里拆出来交给集合**，地址或端口名单越长，这个差别越明显；纯规则数量不大、逻辑分支很复杂的场景，两者差距没有想象中那么夸张。

规模问题的正解是把逐条比较换成一次查找，iptables 侧的答案是 `ipset`，把地址或端口放进内核集合，规则用 `-m set --match-set <名字> src` 一次匹配，集合元素增删不影响规则本体；nftables 侧则把集合与映射做成原生对象，匿名集合、命名集合与 `vmap` 层层递进。

```bash
$ ipset create trusted hash:net
$ ipset add trusted 10.0.0.0/8
$ iptables -A INPUT -m set --match-set trusted src -j ACCEPT

$ ipset list trusted
Name: trusted
Type: hash:net
Members:
10.0.0.0/8
```

上面这组命令把 `10.0.0.0/8` 放进名为 `trusted` 的哈希集合，再用一条规则匹配整个集合，后续增减成员只改集合、不动规则顺序；`ipset` 是 iptables 时代的外挂方案，维护时要同时记住集合与规则两份状态，nftables 把这两份状态收进了同一个事务里。

集合本身也有容量约束，`size` 决定内核为集合预留的空间，调大占内存，调小则在元素满后插入失败；`timeout` 决定元素过期时间，调大让过期元素驻留更久，调小则元素频繁过期重加，表项抖动；真正需要按业务形态选的是「名单变化频率」与「匹配频率」，不是盲目把参数拉满。

如果目标不是规则多而是转发量大，内核还提供了流表卸载这条路径，`nf_flowtable` 把已经确认的转发流五元组与出接口、下一跳、二层头改写方式缓存起来，后续包在 ingress 附近直接走加速路径，绕过完整的转发流程。

被卸载的条目在连接跟踪里会多出 `IPS_OFFLOAD` 位，`/proc/net/nf_conntrack` 会打印 `[OFFLOAD]` 标记，硬件卸载还会打印 `[HW_OFFLOAD]`；流表项老化由 `nf_flowtable_tcp_timeout` 与 `nf_flowtable_udp_timeout` 控制，默认都是 30 秒，到期后连接回到 conntrack 继续管理。

需要注意两个边界：流表只加速已建立的转发流，本机收发的流量不在此列；流表项与连接跟踪条目的生命周期是两套东西，改规则之后旧流不一定立刻失效，排查「规则改了流量照旧」时要记得这一层。

eBPF 与 XDP 是另一条路，XDP 挂在驱动收包最早的位置，可以在分配 `sk_buff` 之前就丢弃或重定向，代价是处理能力受限于单包、无状态的模型；`tc` 层的 eBPF 能做更复杂的事，代价是要自己维护程序与 map。

它们与 netfilter 的关系是并存而非替代，Cilium 这类方案用 eBPF 承担主要数据面，自己维护连接跟踪与 NAT 映射，但仍然保留 netfilter 处理部分兼容场景，例如 `hostNetwork` 的进程、不由它接管的流量以及仍然依赖 iptables/nftables 的老规则。

XDP 程序能返回的判决包括 `XDP_PASS`、`XDP_DROP`、`XDP_TX`、`XDP_REDIRECT` 与 `XDP_ABORTED`，它运行在驱动分配的页面上，拿不到完整的 `sk_buff`，因此也不具备 netfilter 那套连接跟踪与分片重组上下文；`tc` 层的 eBPF 程序挂在 `clsact` 的 ingress 与 egress 上，能看到 `sk_buff`，但要想做连接跟踪仍需要自己写 map、定时器与垃圾回收，复杂度会立刻回到 conntrack 当年解决的那些问题上。

规则集规模增长之后，与其凭感觉猜哪条规则慢，不如把可观测性补上，`perf top` 里 `ipt_do_table` 或 `nft_do_chain` 的符号占比能告诉你 CPU 花在了哪一层，`iperf3` 与软中断计数能告诉你吞吐上限在哪，规则调整前后用同一份流量跑一遍才是可信的比较。

```bash
$ perf top -g --sort symbol | grep -E 'ipt_do_table|nft_do_chain|nf_hook_slow'
$ iperf3 -c 10.0.0.2 -t 30
```

第一行看的是内核符号在采样窗口内的占比，第二行给出一条可控的吞吐基线，两者一起看才能判断瓶颈来自规则匹配、连接跟踪查找还是网卡与 qdisc，单看其中一个数字很容易得出相反的结论。

如果瓶颈落在连接跟踪查找上，`/proc/net/stat/nf_conntrack` 与 `conntrack -S` 里的 `search_restart` 会开始增长，说明哈希链在并发查找期间发生了变动或者链太长，这时候要调的是桶数与表容量，而不是继续往 `filter` 链里加规则，连接跟踪的统计口径与处置判据会在下一篇统一展开。

协议栈收包路径与 XDP 的位置，我在 [[Linux/网络协议栈与套接字/07 Linux 网络包的完整收发路径——软中断、NAPI 与 XDP|完整收发路径]] 那一篇里拆过，网卡特性与 offload 对规则匹配的影响则属于 [[Linux/网络转发与虚拟网络/11 网卡特性与链路聚合——offload、bond 与 ethtool 读数|网卡特性与链路聚合]] 的范围，这里只需要记住一条：**规则集规模、包转发量与是否需要七层语义，共同决定了该把判断放在 netfilter、flowtable 还是 eBPF**。

判断标准不是规则条数本身，而是规则集的变化频率与匹配频率：几十条静态规则直接用 iptables 或 nftables 链就够了，几百到几千个地址或端口用 nftables 命名集合或 iptables 配 `ipset`，上万条且频繁增删就考虑 nftables 集合配 `timeout` 或 eBPF map，转发吞吐是瓶颈则考虑 flowtable 或 XDP 卸载。

## 排查：包被谁拦了与六个常见误区

讲完机制，最后把视角切回排障现场：面对「某个方向不通」，最有效的顺序是先用计数确认有没有发生，再用顺序缩小到哪一步，然后才插探针做二分，最后用协议栈计数器排除协议栈之前的问题。

跳过前两步直接打日志是最常见的低效做法，因为日志会告诉你很多事，但没有计数做对照，你无法判断某条日志没有出现是因为包没来，还是因为规则根本没走到。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["现象：某个方向不通"] --> B["1 看计数<br/>规则 pkts 与链头 policy 计数"]
    B --> C{"规则计数在涨吗"}
    C -->|"不涨"| D["2 看顺序<br/>iptables -S 或 nft -a"]
    C -->|"在涨"| E["命中并给出判决<br/>检查 verdict 是否过严"]
    D --> F["3 插探针<br/>LOG、counter 或 nft monitor trace"]
    E --> F
    F --> G["4 协议栈计数器<br/>nstat 排除进包之前"]
    G --> H["落点：链路、路由、netfilter 或上层协议"]

    classDef step fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef out fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class B,D,F,G step
    class H out
```

如上图所示，四步的顺序不是随意的，计数比规则文本更可信，规则文本告诉你可能发生什么，计数告诉你实际上发生了什么，先把「有没有走到」这件事定下来，后面的判断才有意义。

第一步的三个观测入口是 `iptables -t filter -L -n -v --line-numbers`、`iptables -t nat -L -n -v` 与 `nft -a list ruleset`，`nft` 侧要看的是规则后面的 `counter packets N bytes M`、链的 `policy` 以及 `-a` 打出的 `# handle`。

计数能区分三种完全不同的失败：规则计数为 0，说明包根本没走到这条规则，可能被前面的规则截走，可能走的是别的链，也可能压根没进这台机器；规则计数在涨而链头策略计数不涨，说明这条规则命中了并给了判决，后面没机会再执行；规则计数为 0 但链头策略计数在涨，说明包走到了链尾被策略处理，问题在没写放行规则而不是写错了拒绝规则。

第二步看顺序，一条 `DROP` 排在 `ACCEPT` 前面时，后面的 `ACCEPT` 永远等不到包，而 `iptables -L` 的输出里两条规则看起来都「存在」，很容易被误判；`iptables -S` 与 `nft -s list chain` 打出来的行序就是执行顺序，看位置比看表格快。

第三步插观察点，`LOG` 是 iptables 里最常用的不终止动作，命中之后包继续往下走，但它每条命中都会写内核日志，必须配 `-m limit`，一个每秒几千包的接口上不加限速地打日志，几分钟就能把 `/var/log` 撑满；nftables 侧最轻的观察点是加一条只计数的规则，更细粒度的追踪用 `meta nftrace set 1` 配 `nft monitor trace`。

```bash
# 观察点：-I 插到最前，LOG 不终止，包继续往下走
$ iptables -t filter -I INPUT 1 -p tcp --dport 8080 \
    -m limit --limit 10/min -j LOG --log-prefix "probe8080: "

# nftables 侧最轻的观察点，只加计数
$ nft insert rule inet filter input tcp dport 8080 counter
```

这两条命令都在不改判决的前提下增加可观测性，`LOG` 里的 `--limit 10/min` 是必须的，`counter` 定位完直接删掉即可；容器里打的 `LOG` 进的是宿主机内核日志，容器内部看不到，多租户机器上尤其要小心。

如果 `LOG` 加限速后仍然看不出包在哪个链上消失，可以换用追踪路径，iptables-nft 侧用 `xtables-monitor --trace`，原生 nftables 侧在规则里加 `meta nftrace set 1` 再在另一个终端执行 `nft monitor trace`，内核会把包经过的规则、匹配结果与判决逐条报告出来。

```bash
$ nft insert rule inet filter input meta nftrace set 1
$ nft monitor trace
```

追踪会带来额外开销，只适合短时间窗口，定位完成后必须把 `meta nftrace set 1` 这条规则删掉，否则每个经过的包都会触发一次报告，在高流量网关上比不限速的 `LOG` 还要危险。

第四步用协议栈计数器做排除，`nstat -az IpInReceives IpInHdrErrors IpInAddrErrors IpInDelivers IpForwDatagrams IpInDiscards IpOutRequests IpOutNoRoutes IpOutDiscards` 读的是 `/proc/net/snmp` 与 `/proc/net/netstat`，按官方文档 `Documentation/networking/snmp_counter.rst`，`IpInReceives` 在 `ip_rcv()` 开头就加一，包被丢弃也照样加。

```bash
$ nstat -az IpInReceives IpInAddrErrors IpInDelivers IpForwDatagrams IpInDiscards
#kernel
IpInReceives                    1523001             0.0
IpInAddrErrors                        0             0.0
IpInDelivers                    1489204             0.0
IpForwDatagrams                   30122             0.0
IpInDiscards                          0             0.0
```

这段输出里各列是计数器名、累计值与每秒速率，`IpInAddrErrors` 在目的地址无效或目的地址不是本机且未开转发时增加，`IpInDiscards` 表示 IP 接收路径因内核内部原因丢弃，它并不统计 netfilter 的 `DROP`。

需要明确的是，**IP MIB 计数器只能用来排除，不能给 netfilter 定罪**，netfilter 的 `DROP` 发生在 IP 层钩子上，不会给 `IpInDiscards` 加一，内核里也不存在一个叫 `IPPdropped` 的通用计数器；要确认是 netfilter 丢的，证据只能是规则计数器、连接跟踪的统计，或者 `skb:kfree_skb` 跟踪点里 `reason` 字段给出的 `NETFILTER_DROP` 这类枚举，具体枚举名以目标内核版本为准。

还有一类丢包既不在 netfilter 也不在协议栈内部，而是反向路径过滤 `rp_filter` 造成的，当严格模式在入接口上检查源地址的反向路由，发现回程会从另一块网卡出去时就会静默丢包，现象很像防火墙规则，但 `iptables` 计数器不会涨；多网口、策略路由与非对称路由环境下，`net.ipv4.conf.all.rp_filter` 与每个接口自己的 `rp_filter` 要一起看。

连接跟踪侧的计数器也在排查中扮演排除角色，`conntrack -S` 里的 `invalid` 在涨说明大量报文被判成不属于任何已知连接，`insert_failed` 在涨说明 NAT 转换元组冲突，`drop` 与 `early_drop` 在涨说明表容量已经吃紧；`dmesg` 里的 `nf_conntrack: table full, dropping packet` 是限速打印的，日志条数远小于真实丢包数，不能拿它估算影响面。

抓包点与钩子点也不重合，收方向上 `AF_PACKET` 在 IP 层处理之前就拷走一份，发方向上抓包点在 qdisc 之后，看到的是 netfilter 之后的包；再叠上 offload 改写校验和、分段与 VLAN 标签，就会出现「抓到了包但规则没命中」或者「规则丢了包但没抓到」的现象，抓包点与钩子的完整对照见 [[Linux/网络转发与虚拟网络/13 抓包与故障定位——抓不到包说明什么|抓包与故障定位]]。

把排障中最容易撞见的误区收拢，可以归成六组，第一组是 `policy DROP` 与 `-j DROP` 的混淆，第二组是 `-I` 与 `-A` 混用，第三组是 `PREROUTING` 的 DNAT 与本机发出的 DNAT 混为一谈，第四组是 `FORWARD` 与本机进出的边界，第五组是网桥流量与 `br_netfilter`，第六组是双后端混用与清理旧连接。

第一组里，`-j DROP` 是一条参与匹配与排序的规则，`policy DROP` 只是链的属性，只在所有规则都没给出终止动作时生效，策略计数在链头，规则计数在行内，而且策略拦不住不走这条链的包，本机发出的流量不经过 `INPUT`，`INPUT` 策略再严也没用。

第二组里，`-A` 追加到链尾，结果取决于此前的历史；`-I` 默认插到链首，结果不取决于历史但会覆盖后来者；一份一半 `-A`、一半 `-I` 的初始化脚本跑三遍，规则顺序就会与预期完全不同，幂等配置应该用 `iptables-restore` 整份下发，或者用 `nft -f` 下发整份规则集。

第三组里，`PREROUTING` 的 DNAT 处理「从网卡进来」的包，`OUTPUT` 的 DNAT 处理「本机进程发出」的包，同一个目的地址从外面访问与从本机访问走的是两条路径，这就是「本机访问自己的 Service IP 不生效」的成因；kube-proxy 的 iptables 模式要同时往 `nat` 表的 `PREROUTING` 与 `OUTPUT` 挂规则，原因就在这里，而本机发给本机的包虽然在 `lo` 回环时会再走一次 `PRE_ROUTING`，工程上仍应直接把规则写进 `OUTPUT`，不要依赖那趟回环。

第四组里，`FORWARD` 只处理从一块网卡进来、从另一块网卡出去的包，不看本机进程收发；容器之间的流量在宿主机视角下是从一个 veth 进来、从另一个 veth 出去，走的是 `FORWARD`，宿主机自己的进程访问容器 IP 时包由宿主机发出，走的是 `OUTPUT`，所以「在 `INPUT` 里加规则拦住容器互访」注定无效，而「宿主机自己一切正常、容器之间不通」的常见根因就是 `FORWARD` 策略被改成了 `DROP` 却没人放行。

第五组里，网桥转发默认是纯二层行为，查 FDB 之后直接从另一块网卡出去，全程不碰 IP 层，五个钩子一个都不经过；加载 `br_netfilter` 之后桥接的 IP 帧会被送进 IPv4、IPv6 的 netfilter 钩子，于是 `PREROUTING`、`FORWARD`、`POSTROUTING` 都能看到它们，容器场景里「容器之间互相访问被宿主机 `FORWARD` 拦了」就是它的直接后果。

控制这件事的开关在 `/proc/sys/net/bridge/` 下，`bridge-nf-call-iptables`、`bridge-nf-call-ip6tables`、`bridge-nf-call-arptables` 三个全局开关默认都是 1，每座网桥还有一套 `nf_call_iptables` 之类的桥选项，全局开关与桥选项之间是「或」的关系，想在某座桥上单独关掉必须两处都设为 0，网桥本身的转发细节见 [[Linux/网络转发与虚拟网络/02 二层转发与网桥——MAC 表、泛洪与 STP|二层转发与网桥]]。

第六组里，两套后端混用会让规则「看不见却生效」，排查第一步是确认自己在跟哪套打交道：

```bash
$ readlink -f "$(command -v iptables)"
/usr/sbin/xtables-nft-multi
$ iptables -V
iptables v1.8.10 (nf_tables)
$ ls -l /usr/sbin/iptables* /sbin/iptables* 2>/dev/null
```

这段输出里的 `(nf_tables)` 说明当前二进制走 netlink 后端，确认之后整台机器最好只保留一套写规则的习惯；另一类高频现场是清了 `nat` 规则却发现新连接不生效，或者删了 `conntrack` 里某条旧映射却没有定向删除，前者要核对计数是否只在新建连接时增长，后者要用足够窄的条件先 `conntrack -L` 再 `conntrack -D`，不要动辄 `conntrack -F`。

容器环境里还会遇到一批陌生链名，`docker` 会创建 `DOCKER`、`DOCKER-ISOLATION-STAGE-1`、`DOCKER-USER` 这些自定义链，其中 `DOCKER-USER` 是留给管理员插规则的位置，插在 `DOCKER` 链之前；`kube-proxy` 的 iptables 模式会创建 `KUBE-SERVICES`、`KUBE-POSTROUTING`、`KUBE-MARK-MASQ` 这些链与标记，看到它们时不要急着删，先用 `iptables-save` 留一份快照，再按链名前缀确认是谁生成的。

`iptables -t raw -A PREROUTING -p udp --dport 53 -j CT --notrack` 这种写法也常在排障时被临时加上，用来减轻连接跟踪表压力，代价是这些流量从此失去状态判定与 NAT 能力；如果只给入向加 `NOTRACK` 却让依赖 `ESTABLISHED` 的回程规则继续工作，DNS 应答会在 `filter` 表里被默认策略丢掉，表现为「查询发出去了但没有响应」。

最后的建议是养成留快照的习惯，变更前执行 `iptables-save > /root/iptables.before` 与 `nft list ruleset > /root/nft.before`，变更后比对新旧两份文本，确认没有意外的链被创建、没有规则被别家组件顺手改写；在容器节点上，这份快照往往比日志更能说明「刚才到底是谁动了规则」。

最后还要记住命名空间的边界，iptables 与 nftables 的规则集与 `ip_forward` 这类 sysctl 按网络命名空间隔离，而连接跟踪虽然由所有命名空间共享同一张全局哈希表，条目却带着 `ct_net` 归属、哈希值里也混入了 `net_hash_mix()`，计数按命名空间各自维护，所以宿主机上 `iptables -L` 一切正常，不代表容器自己的命名空间里没有一条默认拒绝，容器里看不到宿主机规则，也不代表包进出宿主机时不会在宿主机的命名空间里过一次钩子。

判断自己看的是哪套栈，用 `nsenter -t <pid> -n iptables -t filter -L -n -v` 进入目标进程的网络命名空间执行同一条命令，用 `lsns -t net` 列出所有网络命名空间，再用 `readlink /proc/<pid>/ns/net` 的 inode 号确认归属，这一步不能省，否则后面所有读数都可能来自错误的机器视图。

## 总结

在今天这篇文章中，我为你详细讲解了 netfilter 的五个检查点、iptables 表链优先级、nftables 的规则集模型以及排查丢包的方法。

我们先沿着报文进本机、过本机、出本机三条路，看到了 `PRE_ROUTING`、`LOCAL_IN`、`FORWARD`、`LOCAL_OUT`、`POST_ROUTING` 五个钩子相对路由判决的位置，也解释了为什么 `PRE_ROUTING` 的 DNAT 能直接改变路由，而 `POST_ROUTING` 的 SNAT 不影响出接口却又依赖连接跟踪记下的映射才能把回程包改回来。

接着我们拆开 iptables 的五张表，看到表按功能切分、钩子按位置切分，两者交叉之后才有了 `NF_IP_PRI_*` 这组数值决定的流水线，也看清了 `nat` 表只在首包遍历规则、策略与 `-j DROP` 分属两个层次、自定义链没有钩子这些容易混淆的细节。

然后我们走到 nftables，看到它换掉的是规则集的存储与求值模型：表只是组织容器，基链显式声明类型、钩子与优先级，集合把多值匹配从 N 条规则里拆出来，`accept` 只结束当前链而 `jump` 与 `goto` 只在是否回跳上有差别，同时也要留意 `iptables-legacy` 与 `iptables-nft` 两套后端互不可见。

最后我们把规则规模、flowtable 与 eBPF 的位置摆在一起，说明 netfilter 并没有被取代，而是与流表、XDP、tc eBPF 按判断时机分工，并给出一套从计数到顺序、从探针到协议栈计数器的排查顺序。

**netfilter 提供的是协议栈上的固定位置，iptables 与 nftables 提供的是往这些位置挂规则的两种方式，判断规则能不能生效，看它挂在路由判决之前还是之后，判断丢包该怀疑谁，先看计数排除了谁。**

在下一篇文章中，我们会顺着 `nat` 表只对首包生效这条线索，走进 [[Linux/网络转发与虚拟网络/09 conntrack——连接跟踪、NAT 与表满|conntrack]] 的内部，看看那条被反复提到的连接跟踪条目究竟存了什么、状态与超时怎么计算、表满时又是谁被牺牲。

## 参考资料

1. `iptables(8)`，iptables 1.8 手册页，五张表的定义、内建链与 `-I`/`-A`/`-S`/`-P` 语义: https://man7.org/linux/man-pages/man8/iptables.8.html
2. `iptables-extensions(8)`，`LOG`、`limit`、`TRACE`、`CT`、`set` 等扩展的选项与语义: https://man7.org/linux/man-pages/man8/iptables-extensions.8.html
3. `xtables-nft(8)`，iptables-nft 的定位、`nft_compat` 后端与迁移命令: https://man7.org/linux/man-pages/man8/xtables-nft.8.html
4. `nft(8)` 手册页，地址族与钩子、链类型、`priority`、`nat` 链优先级下限与 flowtable: https://man.archlinux.org/man/nft.8.en
5. nftables wiki，Configuring chains、Netfilter hooks、Sets 与 Verdict Maps 页面: https://wiki.nftables.org/wiki-nftables/index.php/Main_Page
6. Linux 内核源码 `net/netfilter/core.c`、`net/netfilter/nf_nat_core.c`、`net/netfilter/nf_nat_proto.c` 与 `net/netfilter/nf_tables_api.c`: https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/tree/net/netfilter
7. Linux 内核头文件 `include/uapi/linux/netfilter.h`、`include/uapi/linux/netfilter_ipv4.h` 与 `include/uapi/linux/netfilter/nf_tables.h`: https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/tree/include/uapi/linux/netfilter
8. Linux 内核文档 `Documentation/networking/snmp_counter.rst` 与 `Documentation/networking/bridge.rst`: https://docs.kernel.org/networking/snmp_counter.html
