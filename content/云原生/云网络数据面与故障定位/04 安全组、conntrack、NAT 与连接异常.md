---
title: "04 安全组、conntrack、NAT 与连接异常"
date: 2026-12-16
tags: [云原生, 网络, Linux, OpenStack, 故障排查]
keywords: [安全组, conntrack, nf_conntrack, NAT, SNAT, DNAT, iptables_hybrid, openvswitch防火墙, nftables, Hairpin NAT, 端口耗尽, 连接异常, rp_filter]
aliases: [安全组与conntrack和NAT, 云网络 conntrack 与连接异常排查]
---

# 04 安全组、conntrack、NAT 与连接异常

**摘要：**

在云网络排障现场，最令人困惑的工单往往不是网卡彻底掉线，而是「规则看着全对，连接却时通时断，或者刚删掉端口放行规则而旧会话还在正常传输」。这些反直觉现象背后其实只有一条主线：安全组、NAT 与连接跟踪并非三个独立模块，它们在 Linux 内核数据面里共同读写着同一张有容量上限、有哈希桶结构、也有状态超时的 `nf_conntrack` 状态表。本文沿一套固定的多租户拓扑，先拆解共享状态表的双元组哈希结构、Slab 内存账本、`per-netns` 统计口径、`zone` 隔离、无状态 ACL 取舍、Netfilter 钩子优先级与 `NOTRACK` 旁路边界，再对照 `iptables_hybrid`（含 `ipset` 集合）、原生 OVS `ct` 流表（含 `remote_group_id` 展开与 `conjunction` 压缩）及 `nftables` 三种执法实现和 `legacy`/`nft` 双后端陷阱，接着用真实的 `conntrack -L`、`-E`、`-S`、`ovs-appctl dpctl/dump-flows` 和 `ofproto/trace` 输出还原双向五元组、`RELATED` 联动、UDP 流超时判定与 `upcall` 缓存放大现象，随后剖析 SNAT/DNAT、`MASQUERADE`、ICMP 载荷改写、跨节点双重跟踪、Hairpin 回环缺失、五元组端口耗尽与 `ct_mark` 标记复用，最后给出五类连接异常的分诊决策树、三段实战取证切片、非对称 `rp_filter` 校验、多命名空间指标预警及精确清理边界，帮助你把模糊的「偶发连接失败」迅速收拢成可验证、可复现、可度量的内核级根因结论。

## 规则写对了为什么还不通：安全组、conntrack 与 NAT 的共享状态底账

今天我和你分享的主题是：云网络数据面里的安全组、连接跟踪（`conntrack`）与 NAT 究竟是怎么协同运转的，以及它们为什么会联手制造出各种「规则看着完全没问题、但业务连接就是异常」的线上故障。

在前面的 [[云原生/云网络数据面与故障定位/01 从虚机网卡到物理交换机——完整报文路径|01 从虚机网卡到物理交换机]]、[[云原生/云网络数据面与故障定位/02 OVS 的接口、端口、流表与 datapath|02 OVS 的接口、端口、流表与 datapath]] 和 [[云原生/云网络数据面与故障定位/03 Overlay 网络——VXLAN-Geneve、MTU 与分片|03 Overlay 网络]] 中，我们已经沿着报文路径逐跳拆解了虚拟网桥、两层流表缓存与隧道封装的 MTU 分片。

不过，前几篇文章的观察视角始终停留在「单个报文」身上，比如它走哪张网桥、被加上了哪一层隧道头、总字节数有没有超过物理链路上限。

到了今天这一篇，我们必须把观察维度从「单个报文」抬高到「一条连接」，同时先帮你把本篇和相邻篇目的边界划清楚：Neutron 控制面对象、安全组 API 语义与 DVR 路由架构已经由 [[云原生/OpenStack/07 Neutron 进阶——VXLAN、DVR 与安全组|07 Neutron 进阶]] 讲过，今天不再重复配置教程，而是直接钻进宿主机内核与网络命名空间，用真实的报文五元组、`conntrack` 表项和内核 datapath 流表把连接异常拆透。

在日常值班里，只要提起安全组、NAT 和 `conntrack`，很多工程师的第一反应往往是把它们当成三套互不相干的功能，因为在操作界面上它们确实分散在三个完全不同的地方。

租户安全组写在平台控制台的端口策略里，NAT 绑在虚拟路由器或浮动 IP 上，而 `nf_conntrack` 参数却藏在宿主机内核的 `/proc/sys/net/netfilter/` 目录深处。

可一旦数据包真正落进 Linux 内核转发路径，你会看到一个截然不同的底层事实：**安全组与 NAT 只是两个站在前台的规则消费者，它们共同依赖并读写着同一张内核连接跟踪表 `nf_conntrack`。**

我们可以先借用写字楼里的「访客登记簿」来做个理解脚手架。

`nf_conntrack` 就像前台那本访客登记簿，里面写清了「谁在什么时候进过楼、对应哪个内部工位、此刻是否已经离开」；安全组规则就像门禁保安，它不必每次都重新核对身份证件，而是先翻一眼登记簿，只要查到「已登记在册」就直接抬杆放行；NAT 则像前台转接总机，它顺着登记簿上的映射记录，把外部拨进来的公共总机号改写成内部工位的真实分机。

不过，这个类比有一条必须立刻划清的边界：纸质登记簿写上去之后只要不撕就会一直留着，但内核里的 `nf_conntrack` 登记簿既有严格的容量上限（`nf_conntrack_max`），也有自动清理时钟——一条空闲连接只要超过对应状态的超时阈值，或者在表满时触发提前淘汰，它的记录就会被内核悄无声息地抹掉。

为了让你在整篇文章里都能顺着同一组真实感十足的地址追踪每一个数据包，我们先固定下来一套多租户实验拓扑：租户 A 子网是 `10.10.20.0/24`（网关 `10.10.20.1`，本机 `local_vlan=42`，VNI 为 `1042`），虚机 `web-01` 的 IP 是 `10.10.20.12`、MAC 是 `fa:16:3e:1a:2b:01`、端口 UUID 前缀为 `7f3a1c2b-90`（对应 `tap7f3a1c2b-90`），绑定了 RFC 5737 文档网段里的浮动 IP `203.0.113.25`；同子网的客户端虚机 `app-01` IP 为 `10.10.20.15`；外部访问客户是 `198.51.100.88`，远端数据库是 `203.0.113.200:3306`，路由器默认 SNAT 出口 IP 为 `203.0.113.10`；此外，同一台宿主机上还跑着另一个同样使用 `10.10.20.0/24` 的租户 B（本机 `local_vlan=43`，VNI 为 `1043`）。

我把安全组、NAT、`nf_conntrack` 以及 Netfilter 钩子链在内核里的共享关系画成了下面这张结构图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    PKT["进出虚机或路由器的报文<br/>（五元组：协议、源/目的 IP、源/目的端口）"] --> HOOK["Netfilter Hook 或 OVS ct 动作<br/>（按网络分配 zone，如 42 / 43）"]
    HOOK --> CT[("内核共享表 nf_conntrack<br/>双向 Tuple（ORIGINAL + REPLY）<br/>状态、标记、NAT 映射与超时")]
    SG["安全组规则<br/>（iptables / OVS 流表 / nftables）"] -->|"按 ct_state 放行或丢弃"| HOOK
    NAT["NAT 规则<br/>（qrouter PREROUTING / POSTROUTING）"] -->|"首包写入改写后 REPLY Tuple"| CT
    CT -->|"返回 +trk+new / +est / +rel / +inv"| DEC["转发决策<br/>（output / drop / 改写包头）"]
    ZONEA["租户 A zone=42<br/>10.10.20.12"] -.->|"避免五元组冲突"| CT
    ZONEB["租户 B zone=43<br/>10.10.20.12"] -.->|"避免五元组冲突"| CT

    classDef data fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef ct fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef rule fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef out fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class PKT,HOOK data
    class CT ct
    class SG,NAT,ZONEA,ZONEB rule
    class DEC out
```

图 1 安全组、NAT 与内核共享 `nf_conntrack` 状态表（含多租户 `zone` 隔离）的协作结构

如上图所示，虚机 `web-01` 和租户 B 里那台同名同网段的 `10.10.20.12` 同时跑在一台物理宿主机上，它们之所以不会在全局唯一的 `nf_conntrack` 大表里互相覆写状态，全靠进入跟踪表前打上的 `zone` 标签。

在进一步看规则之前，我们先登录计算节点查出这张表在内核里到底占了多少容量、哈希桶怎么排布，以及单个对象的字节大小。

```bash
$ sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max net.netfilter.nf_conntrack_buckets
net.netfilter.nf_conntrack_count = 42815
net.netfilter.nf_conntrack_max = 262144
net.netfilter.nf_conntrack_buckets = 65536

$ grep nf_conntrack /proc/slabinfo
nf_conntrack       43104  43472    320   25    2 : tunables    0    0    0 : slabdata   1739   1739      0
```

把上面两段输出并排对着看，你马上就能算出两笔非常硬的内核账本。

第一笔账是哈希冲突链表长度：在 Linux 内核源码 `net/netfilter/nf_conntrack_core.c` 里，`nf_conntrack` 本质上是一张带哈希桶数组（`buckets`）的双向哈希表，而且每条 `struct nf_conn` 连接记录会同时把 `ORIGINAL` 和 `REPLY` 两个 `struct nf_conntrack_tuple_hash` 节点插进桶里，计算哈希值时还会混入随机种子来抵御恶意哈希碰撞攻击，内核默认让 `nf_conntrack_max = 4 * nf_conntrack_buckets`（比如 `65536 × 4 = 262144`）。如果运维为了扛高并发只调大了 `nf_conntrack_max` 到 `1048576`，却忘了同步调大 `buckets`（即 `/sys/module/nf_conntrack/parameters/hashsize`），那么满表时每个哈希桶平均要挂 `1048576 / 65536 = 16` 条记录（对应两个方向的节点还要再翻一倍），热点冲突桶甚至会被拉成更长的链表，直接让软中断 CPU 在每次查表遍历时飙高。

第二笔账是不可换出的内核 Slab 内存与命名空间口径：`/proc/slabinfo` 显示当前内核版本里每条 `struct nf_conn` 对象占用 `320` 字节（随内核版本与扩展特性如 `ct_helper`、`ct_label` 启用情况，通常落在 `300` 至 `380` 字节区间），这就意味着 `262144` 条满表时约吃掉 `80 MiB` 内存，加上 `hashsize = 262144` 的桶指针数组本身（在 64 位系统上约 `2 MiB`）总计不到 `85 MiB`；即便把上限扩到 `2097152`，常驻内存天花板也就 `640 MiB` 左右，真正危险的不是这一点内存，而是超时设置过长导致表项堆积并把整机新连接全部堵死。需要注意的是，在较新的 Linux 内核里，`nf_conntrack_count` 和 `nf_conntrack_max` 已经按 Network Namespace 隔离计数，这意味着你坐在宿主机根命名空间里敲 `sysctl net.netfilter.nf_conntrack_count`，看到的可能只是宿主机本身那几千条连接，而真正快被短连接打满的 `qrouter-*` 或 `snat-*` 命名空间必须用 `ip netns exec` 钻进去单独查看。

说到这里，不妨先回答一个经常被混淆的设计选择问题：既然有状态安全组这么折腾，为什么不干脆像物理接入交换机上的无状态 ACL 那样逐包匹配五元组呢？答案其实算笔规则账就明白了：在无状态 ACL 里，你允许虚机主动访问 `3306` 端口后，为了放行回包，不得不在入方向额外敞开全部临时源端口范围（如 `1024-65535` 或 `32768-60999`）的入向通行权限，这等于顺手把虚机上所有监听着高危端口的服务一并暴露给了外部扫描者；有状态模型用一张有容量和超时的 `nf_conntrack` 表，换来了精准的单向最小放行语义，这也正是云平台安全组宁愿管理状态表代价也绝不退回纯无状态 ACL 的根本原因。

另外，在早年内核版本里，`nf_conntrack` 还默认开启过协议辅助模块（`nf_conntrack_helper`，用于动态识别 FTP、SIP、TFTP 等协商出随机数据端口的老协议并写入 `nf_conntrack_expect` 期望表），但由于自动推测容易被攻击者利用伪造报文诱导防火墙开洞，从 Linux `4.7` 起上游已经默认把 `net.netfilter.nf_conntrack_helper` 关成了 `0`；如果你在维护依赖主动模式 FTP 的遗留业务时发现控制通道通着、数据通道却死活建不起来，就该检查是否显式配置了 `CT --helper` 规则，而不要盲目把全局自动助手打开。

除了容量与内存，你还需要弄明白 `conntrack` 在 Linux Netfilter 五个钩子点（`PREROUTING`、`INPUT`、`FORWARD`、`OUTPUT`、`POSTROUTING`）里的精确出场顺序，否则你永远解释不清为什么「`raw` 表能跳过连接跟踪」以及「为什么安全组规则里看到的总是 DNAT 之前或之后的 IP」。

按内核 `include/uapi/linux/netfilter_ipv4.h` 定义的优先级数值（数字越小越先执行），一条报文经过 `PREROUTING` 时的典型流水线依次是：`raw` 表（`-300`）→ `nf_conntrack` 查表建立跟踪（`-200`）→ `mangle` 表（`-150`）→ `nat` 表 `DNAT`（`-100`）；随后路由判断决定报文进入 `INPUT` 还是 `FORWARD`，再进入 `filter` 表（`0`）执行包过滤；最后离开本机经过 `POSTROUTING` 时依次走 `mangle`（`-150`）→ `nat` 表 `SNAT`（`+100`）→ `nf_conntrack` 确认提交（`+300`）。

这个优先级顺序直接带来了一个在超高并发网关或存储节点上非常管用的优化手段——利用 `raw` 表（优先级 `-300`，排在 `conntrack` 之前）对纯无状态流量执行 `NOTRACK` 旁路。举个例子，一台每天跑着百万 PPS Ceph 副本流量或专线监控探测的宿主机，如果在管理网或特定无状态端口上加上下面两条规则，这些包就会完全绕过 `nf_conntrack`：

```bash
$ iptables -t raw -A PREROUTING -p tcp --dport 6800:7300 -j CT --notrack
$ iptables -t raw -A OUTPUT -p tcp --sport 6800:7300 -j CT --notrack
$ iptables -t filter -A INPUT -m conntrack --ctstate UNTRACKED -j ACCEPT
```

你可以看到，前两条规则在 `-300` 优先级打上了 `UNTRACKED` 标记，让报文压根不进 `nf_conntrack` 表，从而省下全部查表与建表开销；但第三条规则也瞬间暴露了代价——一旦某个连接被设为 `UNTRACKED`，它就彻底丧失了 `ESTABLISHED`/`RELATED` 状态，不仅有状态安全组和防火墙的默认拒绝链会把它当非法包挡住（必须额外放行 `UNTRACKED`），任何依赖 `conntrack` 的 NAT 映射也会随之失效，所以这套旁路绝不能随便套用在普通租户虚机的业务网卡上。

也正因为安全组与 NAT 在底层共用同一份 `struct nf_conn`，你在生产里才会碰到「改了安全组规则，已建立的 SSH 窗口却纹丝不断」以及「调完某条安全组匹配条件让流量多建了一批跟踪项，结果隔壁路由器命名空间的 NAT 出口跟着一起报连接失败」这些跨模块连锁故障。

## 安全组是怎么落进数据面的：iptables_hybrid、OVS ct 流表与 nftables 规则核对

搞清楚了共享状态表与钩子优先级的底账，接下来我们顺着报文进出虚机 `web-01` 的真实路径，看一看安全组规则到底是怎样被翻译进数据面的。

在经典 OpenStack Neutron 以及现代 Linux 虚拟化宿主机上，你最常碰到的有状态包过滤执法后端共有三种：`iptables_hybrid`、原生 OVS `openvswitch` 防火墙驱动，以及新一代 Linux 内核默认逐步普及的 `nftables`。

为什么早期 OpenStack 会出现 `iptables_hybrid` 这种在 `tap7f3a1c2b-90` 和 `br-int` 之间硬生生夹进一座 Linux 网桥 `qbr7f3a1c2b-90` 的奇特结构呢？其实原因就藏在刚才的钩子机制里：经典的 `iptables` 依赖 Netfilter 钩子（必须配合内核模块 `br_netfilter` 才能在二层网桥转发路径上抓到报文），而数据包直接穿过 `openvswitch.ko` 内核模块时压根不会触发那些 Linux 网桥钩子，所以早期只能多修一座 `qbr` 网桥给 `iptables` 当「执法岗亭」。

顺手提醒两个让无数新手排查一整天的 `iptables_hybrid` 隐蔽开关与双后端陷阱。第一个陷阱是 `net.bridge.bridge-nf-call-iptables`：如果有人在宿主机调优脚本里为了提升性能把这个参数误改成了 `0`，那么二层流量穿过 `qbr` 网桥时就会直接绕开所有 `iptables` 安全组链，从控制台看规则一条没少，但安全组已经彻底变成摆设（而且 `iptables -nvL` 里的匹配计数器会永远冻在 `0`）。

第二个陷阱则是现代 Linux 发行版上普遍存在的 `iptables-legacy` 与 `iptables-nft` 双后端共存：当底层组件（例如 Neutron 或容器运行时）通过 `iptables-nft` 把规则写进了内核 `nf_tables` 后端，而你登录宿主机敲下的 `iptables` 软链接恰好指着旧的 `iptables-legacy` 时，终端里打印出来的会是一张空空如也的规则表，直接把你带进「规则没下发」的错误判断里——排查第一步务必顺手敲一眼 `iptables -V` 确认括号里写的是 `(nf_tables)` 还是 `(legacy)`。

```bash
$ sysctl net.bridge.bridge-nf-call-iptables net.bridge.bridge-nf-call-ip6tables
net.bridge.bridge-nf-call-iptables = 1
net.bridge.bridge-nf-call-ip6tables = 1
```

确认了这个开关是 `1` 之后，我们直接把 `iptables_hybrid` 下 `web-01`（端口 `7f3a1c2b-90`）的入向和出向过滤链打印出来，逐行看清它到底是怎么做到「只配一条出方向规则就能收到回包」的。

```bash
$ iptables -t filter -nvL neutron-openvswi-o7f3a1c2b-9
Chain neutron-openvswi-o7f3a1c2b-9 (2 references)
 pkts bytes target     prot opt in     out     source               destination
1842K  192M RETURN     all  --  *      *       0.0.0.0/0            0.0.0.0/0            state RELATED,ESTABLISHED
    0     0 DROP       all  --  *      *       0.0.0.0/0            0.0.0.0/0            state INVALID
  312 18720 RETURN     tcp  --  *      *       0.0.0.0/0            203.0.113.200        tcp dpt:3306
   14   840 neutron-openvswi-sg-fallback  all  --  *      *       0.0.0.0/0            0.0.0.0/0

$ iptables -t filter -nvL neutron-openvswi-i7f3a1c2b-9
Chain neutron-openvswi-i7f3a1c2b-9 (2 references)
 pkts bytes target     prot opt in     out     source               destination
2105K  845M RETURN     all  --  *      *       0.0.0.0/0            0.0.0.0/0            state RELATED,ESTABLISHED
    0     0 DROP       all  --  *      *       0.0.0.0/0            0.0.0.0/0            state INVALID
   48  2880 RETURN     tcp  --  *      *       198.51.100.88/32     0.0.0.0/0            tcp dpt:443
  129  7740 neutron-openvswi-sg-fallback  all  --  *      *       0.0.0.0/0            0.0.0.0/0

$ iptables -t filter -nvL neutron-openvswi-sg-fallback
Chain neutron-openvswi-sg-fallback (4 references)
 pkts bytes target     prot opt in     out     source               destination
  143  8580 DROP       all  --  *      *       0.0.0.0/0            0.0.0.0/0
```

请你仔细盯住这两条链最顶上的规则和真实流量计数。

当 `web-01` 主动向远端数据库 `203.0.113.200:3306` 发起第一个 TCP SYN 包时，报文命中出向链 `o7f3a1c2b-9` 的第三条规则（`tcp dpt:3306`），随后 `RETURN` 放行并顺着后续 `POSTROUTING` 确认钩子把这条连接正式写进内核 `nf_conntrack` 表。

等到数据库返回 SYN-ACK 报文时，虽然入向链 `i7f3a1c2b-9` 里压根没有任何一条写着 `3306` 的规则，但这个回包依然稳稳命中了入向链第一行的 `state RELATED,ESTABLISHED` 并被直接 `RETURN` 放行——上面输出里那高达 `2105K` 个入向报文、对比仅 `48` 个匹配 `443` 端口的新建入向连接，直观证明了存量回程靠的是连接状态而不是双向白名单。

反过来看，要是有人顺手删掉了出向链里的 `tcp dpt:3306` 规则，新建连接在出向就被送进 `sg-fallback` 直接 `DROP`，压根建不出 `nf_conntrack` 表项，回包也就永远进不来。不过，如果这台 `web-01` 上原本就有一条正在跑的 SSH 或数据库长连接，你刚删完白名单规则时会发现旧连接依然能敲命令——因为第一行的 `ESTABLISHED` 优先级高过白名单，只要你不显式执行 `conntrack -D -p tcp --dport 3306 -s 10.10.20.12` 把存量表项拔掉，安全组收紧就只对「新建立的连接」生效。

**安全组在本质上是一个「无序、纯白名单、默认拒绝、有状态」的端口级访问控制模型，它不包含传统硬件防火墙那种按顺序首条命中的显式 `DENY` 黑名单语义。**

接下来，我们把视线切到彻底拆除 `qbr` 网桥的现代方案：Neutron 原生 `openvswitch` 防火墙驱动（`firewall_driver = openvswitch`）。

在这个模式下，`tap7f3a1c2b-90` 直接插在 `br-int` 上（假设它的 `ofport` 为 `14`，写入寄存器 `reg5=0xe`；网络 `local_vlan=42` 写入寄存器 `reg6=0x2a`），安全组规则被编译进 `br-int` 的多张 OpenFlow 流表：`table=60`（`TRANSIENT_TABLE`）分流后，`table=71`（`BASE_EGRESS_TABLE`）和 `table=72`（`RULES_EGRESS_TABLE`）负责出向，`table=81`（`BASE_INGRESS_TABLE`）和 `table=82`（`RULES_INGRESS_TABLE`）负责入向，`table=93`（`DROPPED_TRAFFIC_TABLE`）负责集中丢弃与可选的规则日志。

下面这张流程图还原了一个数据包进入 `br-int` 后，为什么必须在 OpenFlow 流水线里折返（`recirculate`）一次，才能完成有状态安全组判断。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    IN["报文抵达 br-int table=60<br/>（写 reg5=ofport, reg6=local_vlan=42）"] --> T71["table=71 BASE_EGRESS<br/>防欺骗校验 + 匹配 ct_state=-trk,ip"]
    T71 -->|"执行动作 ct(table=72,zone=reg6)"| KCT["内核 nf_conntrack 查表<br/>（按五元组 + zone=42 哈希）"]
    KCT -->|"recirculate 带回 ct_state"| T72{"table=72 RULES_EGRESS<br/>检查 ct_state 标志位"}
    T72 -->|"+est-rel-rpl+trk<br/>（存量已建连接）"| ALLOW["table=73 ACCEPTED_EGRESS<br/>直接放行转发（NORMAL）"]
    T72 -->|"+new-est+trk<br/>（新建连接查白名单）"| MATCH{"命中 tcp dst=3306 等规则？"}
    MATCH -->|"是"| COMMIT["ct(commit,zone=42)<br/>写入表项并放行"]
    MATCH -->|"否"| DROP["table=93 DROPPED_TRAFFIC<br/>丢弃报文"]
    T72 -->|"+inv+trk<br/>（非法状态报文）"| DROP

    classDef entry fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef ct fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class IN,T71,T72,MATCH entry
    class KCT ct
    class ALLOW,COMMIT ok
    class DROP bad
```

图 2 OVS 原生防火墙驱动在 `br-int` 上调用内核 `nf_conntrack` 并触发一次 `recirculate` 的流表流水线

从上图中不难看出，刚进 `br-int` 的普通 IP 包起初并不知道自己属于哪条连接，跟踪标志位是 `-trk`（Untracked，未跟踪）。

我们直接在计算节点上用 `ovs-ofctl dump-flows br-int` 把 `web-01`（`reg5=0xe`，`reg6=0x2a`）对应的 `table=71` 防欺骗校验和 `table=72` 安全组核心流表一起查出来。

```bash
$ ovs-ofctl dump-flows br-int "table=71" | grep -E "reg5=0xe"
 cookie=0x9c82a1, duration=8421.3s, table=71, n_packets=1842910, n_bytes=192881204, priority=95,ip,reg5=0xe,dl_src=fa:16:3e:1a:2b:01,nw_src=10.10.20.12 actions=ct(table=72,zone=NXM_NX_REG6[0..15])
 cookie=0x9c82a1, duration=8421.3s, table=71, n_packets=23, n_bytes=1380, priority=10,reg5=0xe actions=drop

$ ovs-ofctl dump-flows br-int "table=72" | grep -E "reg5=0xe"
 cookie=0x9c82a1, duration=8421.3s, table=72, n_packets=1842584, n_bytes=192861644, priority=80,ct_state=+est-rel-rpl+trk,ip,reg5=0xe actions=resubmit(,73)
 cookie=0x9c82a1, duration=8421.3s, table=72, n_packets=312, n_bytes=18720, priority=70,ct_state=+new-est+trk,tcp,reg5=0xe,nw_dst=203.0.113.200,tp_dst=3306 actions=ct(commit,zone=NXM_NX_REG6[0..15]),resubmit(,73)
 cookie=0x9c82a1, duration=8421.3s, table=72, n_packets=0, n_bytes=0, priority=50,ct_state=+inv+trk,ip,reg5=0xe actions=resubmit(,93)
 cookie=0x9c82a1, duration=8421.3s, table=72, n_packets=14, n_bytes=840, priority=10,ip,reg5=0xe actions=resubmit(,93)
```

读懂这六行输出，你就能瞬间解开生产里的另一类悬案。

先看 `table=71` 里的 `priority=95` 和 `priority=10`：在进入安全组匹配之前，OVS 已经顺手做完了 Port Security（端口安全防欺骗）检查，只有源 MAC 是 `fa:16:3e:1a:2b:01` 且源 IP 是 `10.10.20.12`（或者在 `allowed_address_pairs` 里登记过的 Keepalived VIP）的包才会被送进 `ct(table=72,zone=NXM_NX_REG6[0..15])`；上面那 `23` 个未匹配的包直接就地 `drop`，连 `table=93` 的安全组丢包日志都进不去，所以当你发现虚机挂着漂移 VIP 发包却「安全组放行 `0.0.0.0/0` 依然不通、且无任何安全组丢包记录」时，问题就藏在这行 `priority=10` 里。

再看 `table=72`：内核查完 `zone=42` 的 `nf_conntrack` 表之后带着新 `ct_state` 跳回 `table=72`；存量连接（`+est-rel-rpl+trk`）在 `priority=80` 命中并直接 `resubmit(,73)` 放行；新建连接（`+new-est+trk`）命中 `203.0.113.200:3306` 后执行 `ct(commit,zone=NXM_NX_REG6[0..15])` 真正写入内核表后再放行；未命中白名单的新包或非法状态包（`+inv+trk`）则统统掉进 `table=93` 丢弃。

需要注意的是，OVS 防火墙这种「白名单命中后才 `ct(commit)`」的顺序虽然让非法扫描新包不会直接写满 `nf_conntrack`，可只要白名单放行了一个根本没人应答的目标地址（譬如业务代码不停重试一台已下线数据库），每一个放行的 SYN 还是会被 `commit` 进去并白白霸占 `120` 秒 `SYN_SENT` 槽位。

此外，既然现代 Linux 发行版与云原生组件（包括新版 `kube-proxy`、部分 CNI、`firewalld` 和 `libvirt`）都在向 `nftables` 演进——这和 [[云原生/Kubernetes核心原理与架构/16 Service、EndpointSlice 与 kube-proxy——从 iptables、IPVS 到 nftables 与 eBPF LB|16 Service、EndpointSlice 与 kube-proxy]] 的数据面换代如出一辙——我们不妨顺手看一眼等价的有状态 `nftables` 规则集。

```bash
$ nft list table inet sg_demo
table inet sg_demo {
	chain vm_web01_in {
		type filter hook forward priority filter; policy drop;
		ct state established,related accept
		ct state invalid drop
		ip saddr 198.51.100.88 tcp dport { 80, 443 } ct state new accept
		counter packets 129 bytes 7740 drop
	}
}
```

可以看到，`nftables` 的状态语义和前两者完全同源——先放行 `established,related`，再丢弃 `invalid`，再按原生集合 `{ 80, 443 }` 匹配 `ct state new` 并以 `policy drop` 默认丢弃——但它把规则编译进内核字节码并支持 O(1) 哈希集合与映射表，彻底告别了 `iptables` 在几万条规则下线性的链表遍历开销和整表原子锁替换抖动（早期 `iptables_hybrid` 只能靠额外的 `ipset` 缓解 `remote_ip_prefix` 膨胀问题，而 `nftables` 把集合做成了内核一等公民）。

这里还必须揭开一个大规模集群里极易引爆控制面抖动的设计细节，那就是安全组里的 `remote_group_id`（引用远端安全组）规则展开代价。设想一个弹性伸缩应用组共有 `500` 台虚机共享 `sg-app` 安全组，管理员图省事配了一条「允许来自 `sg-app` 的 TCP `8080` 入向」：控制面一旦每次扩缩容增删一台虚机，就必须把 `sg-app` 里所有成员的 IP 列表推送给集群里每一台承载着该安全组虚机的计算节点。

在 `iptables_hybrid` 模式下，Neutron 会借助 `ipset`（`hash:net` 哈希集合）把这 `500` 个 IP 压进一条 `iptables` 规则引用里，每次扩容只需增量 `ipset add` 一个 IP；而在原生 `openvswitch` 防火墙驱动里，早期版本如果没有启用或没法命中 `conjunction`（合取流表压缩）优化，一条引用了 `500` 个源 IP 和 `10` 个端口范围的规则就会被展开成数千条 OpenFlow 流表，在千节点规模下直接把 `ovs-agent` 的每轮 `rpc_loop` 拖慢到数十秒，连带造成新创建虚机卡在 `vif_plugging_timeout`。顺带提醒一句：在 `iptables_hybrid` 节点排查 `remote_group_id` 规则时，只看 `iptables -nvL` 里的集合名称看不出成员是否同步漏掉，必须配合下面这条 `ipset list` 直接核对里面到底有没有对端虚机的真实 IP：

```bash
$ ipset list NIPv49a8b7c6d-1234-4e55-90 | head -n 10
Name: NIPv49a8b7c6d-1234-4e55-90
Type: hash:net
Revision: 7
Header: family inet hashsize 1024 maxelem 65536
Number of entries: 498
Members:
10.10.20.15
10.10.20.18
```

上面输出里如果发现 `Number of entries` 比控制面实际活跃成员少了一两台，那就说明不是连接跟踪坏了，而是某个端口增删的 RPC 通知丢失导致集合漂移——这种「规则引用正常、底层成员缺失」的隐患在大型弹性伸缩组里极具欺骗性。

另外，当你需要在线上定位到底哪条安全组规则挡住了业务包时，打开 Neutron 的安全组日志（`logapi`）确实能在 `table=93` 把丢包记录写进内核或 `rsyslog`，但一定要记住给日志规则加上速率限制（如每分钟上限限制），否则一旦遭遇内网端口扫描或业务疯狂重连，海量的丢包日志反而会先一步打满磁盘 I/O 与宿主机软中断 CPU。

还有一条新手经常误删的默认出向规则陷阱值得单独点明：在 OpenStack 创建默认安全组时，平台会自动下发两条宽泛的出方向放行规则（IPv4 与 IPv6 各自放行全量出向）。如果安全审计团队为了「最小权限」直接把这两条出向规则一刀切删掉，却忘了同步补回 DNS（UDP/TCP `53`）、NTP（UDP `123`）、DHCP 续租（UDP `67/68`）、镜像软件源以及 Metadata `169.254.169.254:80` 的出向白名单，虚机很快就会同时出现域名解析失败、时钟大幅漂移、租约到期掉线和 `cloud-init` 报错——所有症状看上去都像是操作系统自己坏了。

不过，不管外壳是 `iptables`、OVS OpenFlow 还是 `nftables`，安全组始终守着两条明确边界：第一，它管的是「允许建立哪些连接」，不管「源地址防伪造」（Port Security）也不管「报文走哪条路径」（路由）；第二，只要不同租户存在网段重叠，就必须靠 `zone` 把它们隔离在同一个全局 `nf_conntrack` 表里的不同空间中——不信的话，你可以直接在下面的第 3 章里亲眼看看 `zone=42` 与 `zone=43` 并存时的真实输出。

## 钻进内核看一条 TCP 连接：从 conntrack -L、datapath 流表到超时状态机

既然三种防火墙最终都落在了同一张 `nf_conntrack` 表上，那么一旦遇到连不通、半路断或者间歇性超时，我们最硬核的取证动作就是直接翻开内核表项，看看一条真实连接在内存里到底记录了什么。

下面我在计算节点上同时抓取了租户 A（`zone=42`）和重叠地址的租户 B（`zone=43`）的 `conntrack -L` 切片输出，里面刻意保留了不同协议和不同状态的六条记录。

```bash
$ conntrack -L 2>/dev/null | grep -E "zone=(42|43)" | head -n 6
tcp      6 431992 ESTABLISHED src=10.10.20.12 dst=203.0.113.200 sport=49152 dport=3306 src=203.0.113.200 dst=10.10.20.12 sport=3306 dport=49152 [ASSURED] mark=0 zone=42 use=1
tcp      6 431987 ESTABLISHED src=10.10.20.12 dst=203.0.113.200 sport=49152 dport=3306 src=203.0.113.200 dst=10.10.20.12 sport=3306 dport=49152 [ASSURED] mark=0 zone=43 use=1
tcp      6 114 SYN_SENT src=10.10.20.12 dst=203.0.113.201 sport=50120 dport=3306 [UNREPLIED] src=203.0.113.201 dst=10.10.20.12 sport=3306 dport=50120 mark=0 zone=42 use=1
tcp      6 108 TIME_WAIT src=10.10.20.12 dst=203.0.113.200 sport=49140 dport=3306 src=203.0.113.200 dst=10.10.20.12 sport=3306 dport=49140 [ASSURED] mark=0 zone=42 use=1
udp      17 24 src=10.10.20.12 dst=10.10.20.2 sport=54211 dport=53 [UNREPLIED] src=10.10.20.2 dst=10.10.20.12 sport=53 dport=54211 mark=0 zone=42 use=1
udp      17 115 src=10.10.20.12 dst=10.10.20.2 sport=54212 dport=53 src=10.10.20.2 dst=10.10.20.12 sport=53 dport=54212 [ASSURED] mark=0 zone=42 use=1
```

请务必停下来把前两行和第三行读透，因为 `conntrack -L` 的结构几乎就是排查所有连接异常与 NAT 谜团的万能钥匙。

前两行里，租户 A 和租户 B 的五元组连同源端口 `49152` 都一模一样，唯一的不同点在于行尾的 `zone=42` 与 `zone=43`——正是因为内核计算哈希键时把 `zone` 一起掺了进去，这两条重叠连接才能相安无事地各自拥有独立的超时倒计时。

而每一条记录内部其实都塞进了两个方向相反的元组：前半组是 `ORIGINAL`（原始方向）元组，对应触发建表的首包；后半组则是 `REPLY`（期望回程方向）元组，表示内核预计「对端回包应当长成这副模样」。只要后续到来的包严丝合缝撞上了 `REPLY` 元组，内核就立刻给它打上 `+rpl` 标志并摘掉 `[UNREPLIED]` 标签；如果双方持续完成交互确认，内核再贴上 `[ASSURED]` 标签。

`[UNREPLIED]` 和 `[ASSURED]` 是表满危机时刻决定连接生死的两个标签：当 `nf_conntrack` 表真的被塞满时，内核在彻底丢包前会先启动 `early_drop`（提前淘汰）机制，专门挑那些挂着 `[UNREPLIED]` 却迟迟等不到回包的半残连接开刀，尽可能保全已经完成双向确认的 `[ASSURED]` 业务连接。

如果再往内核结构体 `enum ip_conntrack_status` 里多看一眼，你还会碰到 `SEEN_REPLY`、`CONFIRMED`、`DYING`、`FIXED_TIMEOUT` 以及新版内核为硬件卸载准备的 `OFFLOAD` 标志位。特别是当你将来接触带 SmartNIC 硬件卸载（TC Flower / `nf_flowtable`）的高性能节点时，处于 `OFFLOAD` 状态的连接数据包会绕过常规软件路径直接由网卡或快表转发，此时你在宿主机 `iptables` 或普通 `tcpdump` 里可能看不到活跃增长的字节计数，千万别误以为这条连接已经断掉了。

顺便把第 3 章切片里那两条 UDP DNS 记录再剖析透一点：在 Linux 内核 `net/netfilter/nf_conntrack_proto_udp.c` 里，UDP 本身没有三次握手，所以第一条单向 DNS 查询包发出后只会被挂上 `30` 秒超时和 `[UNREPLIED]`；等 DNS 服务器返回了应答包后，内核摘掉 `[UNREPLIED]` 但通常依然维持 `30` 秒超时，只有当双向在短时间内继续出现后续交互报文（构成流判定）时，才会正式打上 `[ASSURED]` 并把超时拉长到 `nf_conntrack_udp_timeout_stream`（现代内核默认 `120` 秒，较老内核曾为 `180` 秒）。这也是为什么在没有部署本地 `nodelocaldns` 或 `systemd-resolved` 缓存的高 QPS 集群里，哪怕每个 DNS 请求只活零点几毫秒，依然会在 `nf_conntrack` 表里留下海量的 `30` 秒僵尸 UDP 条目。

除了静态拍快照，排查闪断和秒级超时问题时，我还非常喜欢用 `conntrack -E` 实时订阅内核 Netlink 推送的连接跟踪事件流：

```bash
$ conntrack -E -p tcp --dst 203.0.113.200 --dport 3306
    [NEW] tcp      6 120 SYN_SENT src=10.10.20.12 dst=203.0.113.200 sport=51004 dport=3306 [UNREPLIED] src=203.0.113.200 dst=10.10.20.12 sport=3306 dport=51004 zone=42
 [UPDATE] tcp      6 60 SYN_RECV src=10.10.20.12 dst=203.0.113.200 sport=51004 dport=3306 src=203.0.113.200 dst=10.10.20.12 sport=3306 dport=51004 zone=42
 [UPDATE] tcp      6 432000 ESTABLISHED src=10.10.20.12 dst=203.0.113.200 sport=51004 dport=3306 src=203.0.113.200 dst=10.10.20.12 sport=3306 dport=51004 [ASSURED] zone=42
[DESTROY] tcp      6 src=10.10.20.12 dst=203.0.113.200 sport=51004 dport=3306 src=203.0.113.200 dst=10.10.20.12 sport=3306 dport=51004 [ASSURED] zone=42
```

从这四行实时事件里，你可以亲眼看到一条 TCP 连接如何从 `SYN_SENT`（`120s`）跳到 `SYN_RECV`（`60s`），再跳进 `ESTABLISHED`（`432000s`，同时挂上 `[ASSURED]`），最后在关闭或被淘汰时吐出 `[DESTROY]`；如果某条连接总是刚发出 `NEW` 就卡在 `SYN_SENT` 直到 `120` 秒后直接 `[DESTROY]`，那连抓包都省了一半——根本没收到对端回包。

接下来，我们顺着 [[云原生/云网络数据面与故障定位/02 OVS 的接口、端口、流表与 datapath|02 OVS 的接口、端口、流表与 datapath]] 讲过的控制面/数据面两层架构，敲一条 `ovs-appctl dpctl/dump-flows -m` 看一看刚才那几条连接在内核 datapath 的 megaflow 缓存里长什么样子。

```bash
$ ovs-appctl dpctl/dump-flows -m | grep -E "zone=42|recirc_id\(0x1f\)"
ufid:8b3f1c02-4a21-4e78-9d10-2a4c5e6f7a8b, recirc_id(0),dp_hash(0/0),skb_priority(0/0),in_port(tap7f3a1c2b-90),skb_mark(0/0),ct_state(0/0),ct_zone(0/0),eth(src=fa:16:3e:1a:2b:01,dst=fa:16:3e:1a:2b:fe),eth_type(0x0800),ipv4(src=10.10.20.12,dst=203.0.113.200,proto=6,tos=0/0,ttl=64,frag=no), packets:1842908, bytes:192880900, used:0.012s, actions:ct(zone=42),recirc(0x1f)
ufid:9c4a2d13-5b32-4f89-ae21-3b5d6f7a8b9c, recirc_id(0x1f),dp_hash(0/0),skb_priority(0/0),in_port(tap7f3a1c2b-90),skb_mark(0/0),ct_state(+est-rel-rpl+trk),ct_zone(0x2a),eth(src=fa:16:3e:1a:2b:01,dst=fa:16:3e:1a:2b:fe),eth_type(0x0800),ipv4(src=10.10.20.12,dst=203.0.113.200,proto=6,tos=0/0,ttl=64,frag=no), packets:1842582, bytes:192861360, used:0.012s, actions:push_vlan(vid=42,pcp=0),patch-tun
ufid:aa5b3e24-6c43-409a-bf32-4c6e7a8b9cad, recirc_id(0x1f),dp_hash(0/0),skb_priority(0/0),in_port(tap7f3a1c2b-90),skb_mark(0/0),ct_state(+inv+trk),ct_zone(0x2a),eth_type(0x0800),ipv4(proto=6,frag=no), packets:47, bytes:2538, used:1.420s, actions:drop
```

对照这三条缓存条目，你可以直接读出内核当前的真实转发动作：第一条 `recirc_id(0)` 执行 `ct(zone=42),recirc(0x1f)`；第二条 `recirc_id(0x1f)` 接住重循环回来的已建连接（十六进制 `0x2a` 正是十进制 `42`），打上 VLAN tag `42` 转发到 `patch-tun`；而第三条则是一份现成的定罪证据——`packets:47` 的 TCP 报文因为带上了 `ct_state(+inv+trk)`（非法状态），直接被内核 datapath 就地 `drop` 掉了，它甚至连一次上送用户态 `ovs-vswitchd` 的机会都没有。

顺带把这里和 `ovs-vswitchd` 性能抖动的关系也点透：开启了 OVS `ct` 防火墙之后，每一条新连接至少需要经历 `recirc_id(0)` 与 `recirc_id(0x1f)` 两次内核缓存查找；一旦业务遭遇高并发端口扫描或超短连接风暴（每秒新建数万条不同源端口连接），首包未命中 megaflow 缓存就会把 `upcall` 流量直接拍向用户态 `ovs-vswitchd` 的 handler 线程，导致节点用户态 CPU 飙升甚至出现缓存淘汰抖动。排查「明明 `conntrack` 表没满、连接建连延迟却忽然抖动」时，可以顺手敲一眼 `ovs-appctl upcall/show` 与 `ovs-appctl dpctl/show`，核对 `flows` 数量和 `lost` 计数是否同时跳涨。

如果你想在不发真实业务流量的前提下提前推演某个包会走哪条流表，可以直接用 `ovs-appctl ofproto/trace` 做干跑模拟，注意这里必须显式补上 `ct_state` 与 `ct_zone` 参数：

```bash
$ ovs-appctl ofproto/trace br-int "in_port=14,dl_src=fa:16:3e:1a:2b:01,dl_dst=fa:16:3e:1a:2b:fe,tcp,nw_src=10.10.20.12,nw_dst=203.0.113.200,tp_src=49152,tp_dst=3306,ct_state=trk|new,ct_zone=42"
bridge("br-int")
----------------
 0. in_port=14, priority=100, cookie 0x9c82a1
    load:0xe->NXM_NX_REG5[], load:0x2a->NXM_NX_REG6[], resubmit(,71)
71. ip,reg5=0xe,dl_src=fa:16:3e:1a:2b:01,nw_src=10.10.20.12, priority=95
    ct(table=72,zone=NXM_NX_REG6[0..15])
72. ct_state=+new-est+trk,tcp,reg5=0xe,nw_dst=203.0.113.200,tp_dst=3306, priority=70
    ct(commit,zone=NXM_NX_REG6[0..15]), resubmit(,73)
73. reg6=0x2a, priority=80
    NORMAL
Datapath actions: ct(commit,zone=42),push_vlan(vid=42,pcp=0),3
```

把参数里的 `ct_state=trk|new` 换成 `trk|inv` 或者把 `tp_dst=3306` 换成 `6379`，你一秒就能看到 `Datapath actions` 变成 `drop`，而且准确指出究竟死在 `table=71`（防欺骗）还是 `table=72`（安全组白名单）。

再回过头来看 `ct_state` 里的另一个容易被忽视的标志位：`+rel`（`RELATED`，关联连接）。它和 [[云原生/云网络数据面与故障定位/03 Overlay 网络——VXLAN-Geneve、MTU 与分片|03 Overlay 网络]] 里讲过的路径 MTU 发现（PMTUD）直接挂钩——当 `web-01` 的 `ESTABLISHED` TCP 大包在半路撞上了一台 MTU 只有 `1400` 的路由器时，路由器回发的那条 `ICMP Type 3 Code 4 (Fragmentation Needed)` 差错报文里内嵌了原始 TCP 头，内核 `nf_conntrack` 会精准认出它关联着那条存量 TCP 连接并给它贴上 `RELATED` 标签。如果某套无状态过滤规则把 `ICMP` 统统掐断或者丢弃了 `RELATED`，PMTUD 就会彻底失明，酿成经典的「小包通、大包静默卡死」。

下面这张状态机图完整还原了现代 Linux 内核 `nf_conntrack`（对照 `Documentation/networking/nf_conntrack-sysctl.rst`）的 TCP 状态转换与默认超时时间。

```mermaid
%%{init: {'theme': 'dracula'}}%%
stateDiagram-v2
    [*] --> SYN_SENT: "收到首包 SYN（120s）"
    SYN_SENT --> SYN_RECV: "收到回包 SYN-ACK（60s）"
    SYN_RECV --> ESTABLISHED: "收到第三次握手 ACK（432000s / 5天）"
    ESTABLISHED --> FIN_WAIT: "主动或被动方发 FIN（120s）"
    FIN_WAIT --> CLOSE_WAIT: "收到对端 ACK（60s）"
    CLOSE_WAIT --> LAST_ACK: "另一侧发 FIN（30s）"
    LAST_ACK --> TIME_WAIT: "收到最后 ACK（120s）"
    FIN_WAIT --> TIME_WAIT: "同时关闭 FIN-ACK（120s）"
    ESTABLISHED --> CLOSE: "收到 RST（10s）"
    SYN_SENT --> [*]: "超时回收（[UNREPLIED]）"
    ESTABLISHED --> [*]: "空闲超 432000s 淘汰"
    TIME_WAIT --> [*]: "超时 120s 彻底释放"
    CLOSE --> [*]: "超时 10s 彻底释放"
```

图 3 Linux 内核 `nf_conntrack` 的 TCP 状态机迁移与默认超时时间

从上图中不难看出，Linux 内核默认的 `nf_conntrack_tcp_timeout_established` 高达 `432000` 秒（整整 `5` 天），而真实路径上夹在虚机与外部服务之间的硬件防火墙、NAT 网关、云厂商负载均衡或者经调优的 `qrouter` 跟踪表，空闲超时往往只有 `300` 秒、`900` 秒甚至 `60` 秒。

这就制造了一个非常经典的线上故障：应用连接池建立好长连接后安静了 `10` 分钟没有请求，中间那台防火墙早就把记录删光了，但虚机和宿主机内核还以为它能再活 `4` 天 `23` 小时；等业务复用这条 Socket 发一个孤立的 `PSH+ACK` 过去，中间设备要么直接静默丢弃、要么拍回一个 `RST` 把连接炸断。

除了 `ESTABLISHED` 超时错配，短连接场景下的 `TIME_WAIT` 复用冲突同样让人防不胜防。现代 Linux 虚机如果开启了 `net.ipv4.tcp_tw_reuse = 1`，客户端可以在 `1` 秒之后就拿着刚刚释放的同一个源端口重新连向同一台服务端；按照现代 Linux `nf_conntrack` 的逻辑，只要这个新 `SYN` 带着合法且递增的序列号，内核会自动允许它顶替掉表里还剩 `119` 秒的旧 `TIME_WAIT` 记录。可是，一旦路径中间夹着一台实现较老或者策略较严的硬件防火墙、负载均衡器或 NAT 网关，它不认这个重开机制而把新 `SYN` 直接当作非法重放丢掉，业务端就会看到诡异的「固定周期建连超时 `1` 秒到 `3` 秒后才通」。

除了超时错配，另外两个极隐蔽的 TCP 跟踪开关也常常把正常报文判定成 `+inv+trk`：`net.netfilter.nf_conntrack_tcp_loose`（默认 `1`，允许重启或路径切换后凭半路 `ACK` 补建连接记录；若被安全加固脚本改成 `0`，所有中途切换过来的老连接瞬间全变成非法包被扔掉）以及 `net.netfilter.nf_conntrack_tcp_be_liberal`（默认 `0`，严格校验 TCP 序列号和滑动窗口；在开启了部分非对称路由或特定虚拟网卡卸载导致窗口观测偏差时，严格校验也会误杀合法报文）。

在整体健康度诊断上，只看 `conntrack -L` 远远不够，你必须紧接着拉出每个 CPU 核累计下来的 `conntrack -S` 异常计数器。

```bash
$ conntrack -S
cpu=0   	found=8142093 invalid=47 ignore=12054 insert=0 insert_failed=183 drop=183 early_drop=92 error=0 search_restart=4211 clash_resolve=19
cpu=1   	found=7931044 invalid=12 ignore=11820 insert=0 insert_failed=204 drop=204 early_drop=110 error=0 search_restart=3908 clash_resolve=22
```

我把最关键的几项计数器与内核超时参数整理在了下面这张速查表里，排障时对照着数字增量就能很快定位方向。

| 计数器 / 参数 | 典型默认值或健康特征 | 异常增长时的含义 | 常见真实诱因 |
| :--- | :--- | :--- | :--- |
| `insert_failed` / `drop` | `0` | 插入新连接记录失败并丢包 | 表满（`count == max`）或早期内核并发同五元组竞态（须结合 `dmesg`） |
| `early_drop` | `0` | 表将满时提前淘汰 `[UNREPLIED]` 记录 | 大量未获回复的 SYN 扫描或黑洞目标重试挤占表项 |
| `invalid` | 极低且不持续飙升 | 违反 TCP 状态机或校验和异常 | 非对称路由、中间设备丢弃后残留重传、`tcp_loose=0`、超窗或坏校验和 |
| `clash_resolve` | 极低 | 同源端口并发 UDP 包碰撞后内核合并消解 | 典型如 glibc 默认并行发 DNS `A` 与 `AAAA` 查询复用同一个源端口 |
| `search_restart` | 低且平稳 | RCU 无锁查表期间桶链表发生并发变更而重试 | 高并发短连接创建/销毁密集，或 `hashsize` 偏小导致热点桶竞争 |
| `nf_conntrack_tcp_timeout_established` | `432000` 秒（5 天） | 调太短会杀长连接，太长会堆积僵尸条目 | 须与业务连接池空闲间隔、TCP Keepalive 及中间防火墙超时匹配 |
| `nf_conntrack_udp_timeout` / `_stream` | `30` 秒 / `120` 秒 | DNS/QUIC/隧道短暂停顿即丢失映射 | 较老内核 `_stream` 曾为 `180` 秒；调长前先核对 `[UNREPLIED]` 占比 |
| `ignore` / `error` | `ignore` 可自然增长，`error` 为 `0` | `ignore` 是内核主动跳过跟踪的包，勿误判为故障 | `UNTRACKED` 或特定本地报文会累加 `ignore`；若 `error` 飙升须查内存分配失败 |

这张表里尤其值得铭记的是 `clash_resolve` 和 `insert_failed` 的历史纠葛：在早年 Linux 4.x 内核里，哪怕跟踪表只占用了不到 `10%`，只要 glibc 同时用同一个 UDP 源端口向 DNS 服务器发出 `A` 和 `AAAA` 两条请求，两个软中断线程在两个 CPU 核上同时插入相同五元组，落败的一方就会直接计入 `insert_failed` 并丢包，制造神秘的「偶发 `5` 秒 DNS 解析超时」；而在现代 5.x/6.x 内核加入冲突消解后，这类竞态会被和平合并进 `clash_resolve`。

## NAT 映射如何绑定在连接跟踪上：SNAT、DNAT、回环缺失与端口耗尽算账

读懂了 `conntrack -L` 里的 `ORIGINAL` 与 `REPLY` 两个五元组之后，NAT 的工作原理其实在一瞬间就会变得透明。

**在 Linux Netfilter 体系里，NAT 压根没有维护第二张独立的状态映射表；它只在一条连接的首个 `NEW` 报文经过 `PREROUTING`（DNAT）或 `POSTROUTING`（SNAT）时，改写 `nf_conntrack` 记录里的 `REPLY` 元组，之后这条连接上的每一个正反向报文都只是机械地照着表项改写包头。**

遵循 RFC 3022 定义的传统地址转换语义，我们直接跳进网络节点（或 DVR 计算节点）的路由器命名空间 `qrouter-3c9f01b2-88aa-4e11-b2c3-aabbccddeeff`，把真实的 `iptables -t nat -S` 规则和对应的 `conntrack -L` 映射并排摆出来看。

```bash
$ ip netns exec qrouter-3c9f01b2-88aa-4e11-b2c3-aabbccddeeff iptables -t nat -S | grep -E "203.0.113|10.10.20"
-A neutron-l3-agent-OUTPUT -d 203.0.113.25/32 -j DNAT --to-destination 10.10.20.12
-A neutron-l3-agent-PREROUTING -d 203.0.113.25/32 -j DNAT --to-destination 10.10.20.12
-A neutron-l3-agent-float-snat -s 10.10.20.12/32 -j SNAT --to-source 203.0.113.25
-A neutron-l3-agent-snat -s 10.10.20.0/24 -j SNAT --to-source 203.0.113.10
```

上面这四条规则展示了 Neutron 路由器的两套 NAT 分工：针对绑定了浮动 IP `203.0.113.25` 的 `web-01`，入向流量在 `PREROUTING` 被 DNAT 改写目的 IP 为 `10.10.20.12`，出向流量则在 `float-snat` 被一对一 SNAT 改写源 IP 为 `203.0.113.25`；而子网里没有浮动 IP 的普通虚机 `app-01`，主动访问公网时则统一在 `neutron-l3-agent-snat` 里被多对一 SNAT（即 NAPT / PAT）成共享出口 IP `203.0.113.10`。

紧接着，我们在这个同一个命名空间里查一眼 `conntrack -L`，亲眼核验刚才两种改写在跟踪表里到底长什么模样：

```bash
$ ip netns exec qrouter-3c9f01b2-88aa-4e11-b2c3-aabbccddeeff conntrack -L | grep -E "203.0.113.(25|10)"
tcp      6 431980 ESTABLISHED src=198.51.100.88 dst=203.0.113.25 sport=52140 dport=443 src=10.10.20.12 dst=198.51.100.88 sport=443 dport=52140 [ASSURED] mark=0 use=1
tcp      6 431965 ESTABLISHED src=10.10.20.15 dst=203.0.113.200 sport=49152 dport=3306 src=203.0.113.200 dst=203.0.113.10 sport=3306 dport=49152 [ASSURED] mark=0 use=1
```

请拿放大镜对比这两行里的四个 IP 字段。

第一行是外部客户 `198.51.100.88` 访问浮动 IP `203.0.113.25:443` 的 DNAT 连接：`ORIGINAL` 元组记着 `198.51.100.88:52140 -> 203.0.113.25:443`，而因为 `PREROUTING` 把目的地址改成了 `10.10.20.12`，内核自动把期望的 `REPLY` 元组改写成了 `10.10.20.12:443 -> 198.51.100.88:52140`；等到 `web-01` 把回包送回 `qrouter`，内核命中 `REPLY` 后便自动把源 IP 反向改回 `203.0.113.25` 送给客户。

第二行是普通虚机 `app-01`（`10.10.20.15`）访问外部数据库 `203.0.113.200:3306` 的 SNAT 连接：`ORIGINAL` 保持 `10.10.20.15:49152 -> 203.0.113.200:3306`，而 `REPLY` 元组的目的地址已经被 `POSTROUTING` 改写成了出口 IP `203.0.113.10:49152`（一旦这个端口被别人占了，内核就会顺手挑一个空闲源端口）。

顺带点出一个很多人写自建网关脚本时常混淆的实现差异：为什么 Neutron 显式写 `SNAT --to-source 203.0.113.10` 而不用工程里常见的 `MASQUERADE`？因为 `MASQUERADE` 专为 DHCP 动态变化的外网口设计，不仅每条新连接要多查一次出口网卡 IP，而且一旦网卡地址波动或闪断，`MASQUERADE` 会主动清空绑在该出口上的所有 `nf_conntrack` 条目；在静态公网出口的 `qrouter` 里使用显式 `SNAT`，转发开销更低，也不会在短暂链路抖动时把存量表项全抹掉。

还有一条来自 RFC 4787 的 UDP NAT 行为边界非常值得记住：如果业务跑的是 P2P、音视频 WebRTC 或者某些打洞协议，Linux 默认的 Netfilter NAT 属于偏严格的端口保留/地址与端口相关映射（视目标是否变更决定是否分配新映射端口），当客户端从同一个本地 UDP 端口同时向两个不同外部服务端发包时，如果碰到对称型（Symmetric）映射冲突，外部 STUN 探测到的公网端口就无法被第三方直接复用。

还有一个非常精妙的内核协作细节往往被忽略：经过 SNAT 或 DNAT 改写地址之后，如果半路路由器因为 MTU 不足或者 TTL 归零回了一条 ICMP 差错报文（例如 `Fragmentation Needed` 或 `Time Exceeded`），Linux 内核的 `nf_nat_icmp_reply_translation` 不仅会改写 ICMP 报文外层的 IP 头，还会钻进 ICMP 载荷内部，同步把内嵌的那一段原始 IP 与 TCP/UDP 头里的地址和端口一并翻译还原回去，这样客户端协议栈才能准确认出这封退信究竟对应着哪一条本地 Socket——要是某台中间设备只做半套改写或直接拦掉 ICMP，上层应用就会陷入无休止的超时卡死。

理解了「NAT 映射粒度是整条连接」之后，生产里最容易被误诊为网络抖动的两类 NAT 故障瞬间就清楚了。

第一类故障是端口耗尽（SNAT Port Exhaustion）——它和 `nf_conntrack` 表满是两堵完全独立的容量墙。

即便宿主机的 `nf_conntrack_max` 扩到了 `1048576` 且只用了 `2%`，只要多台无浮动 IP 的虚机共用同一个 SNAT 出口 IP `203.0.113.10`，同时高并发短连接砸向同一个远端 IP 和端口（比如 `203.0.113.200:3306`），可用端口上限依然会被瞬间打满。

我们把这笔算术账算到底：默认情况下 `iptables` SNAT 从 `1024-65535` 挑选源端口（约 `64512` 个；如果规则显式收窄为 `--to-source 203.0.113.10:30000-39999`，那就只剩 `10000` 个端口）。而且 SNAT 的唯一性约束是完整五元组 `(src_ip, src_port, dst_ip, dst_port, proto)`——也就是说，如果你并发访问 `10` 个不同的目标 IP，同一个源端口 `49152` 可以分别复用 `10` 次，全机总并发远超 `65535`；可如果你对着单一目标 `203.0.113.200:3306` 狂建短连接，关闭后的连接还要在 `TIME_WAIT` 里占着坑 `120` 秒（`nf_conntrack_tcp_timeout_time_wait`），那么 `10000` 个端口支撑的理论新建连接速率（CPS）上限只有 `10000 / 120 ≈ 83.3 次/秒`，第 `10001` 条并发连接会立刻映射失败并丢弃。

不仅如此，即使端口池还没有彻底耗尽到 `100%`，当同一目的 IP 下的可用端口占用率攀升过 `85%` 到 `90%` 之后，内核 `nf_nat_get_unique_tuple()` 函数在寻找一个尚未被占用的五元组时，不得不连续碰撞试探几十甚至上百次（使用 `--random-fully` 可以打散起始点减少碰撞和端口可预测性，符合 RFC 6056 安全建议），这会把单核软中断 CPU 在建连高峰期硬生生拉高，让新建连接延迟从亚毫秒飙升到几十毫秒。

遇到这种瓶颈，继续调大 `nf_conntrack_max` 毫无意义，真正的解法只有三条：业务开启连接池复用长连接；拓宽 SNAT 端口范围；或者给路由器配置多个 SNAT 出口 IP（直接把可用端口池乘以出口 IP 数量）。

第二类极隐蔽的故障则是缺少 Hairpin SNAT（发卡 NAT）引发的非对称路由丢包，以及主备切换和后端切流时的旧映射残留。

设想同在 `10.10.20.0/24` 子网里的 `app-01`（`10.10.20.15`）没有走内网 IP，而是直接访问邻居 `web-01` 的浮动 IP `203.0.113.25:443`。如果网关 `qrouter` 上只做了 DNAT 改写目的 IP，却没顺手做一次 Hairpin SNAT 改写源 IP，三次握手会在第二步后瞬间崩盘。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant APP as "客户端 app-01 (10.10.20.15)"
    participant QR as "qrouter (只做 DNAT，未做 Hairpin SNAT)"
    participant WEB as "服务端 web-01 (10.10.20.12)"

    APP->>QR: "1. SYN: 10.10.20.15 -> 203.0.113.25:443"
    Note over QR: "PREROUTING 改写 dst=10.10.20.12<br/>未改写 src，仍为 10.10.20.15"
    QR->>WEB: "2. SYN: 10.10.20.15 -> 10.10.20.12:443"
    Note over WEB: "发现 src=10.10.20.15 就在同子网<br/>跳过网关直接走二层回包"
    WEB-->>APP: "3. SYN-ACK: 10.10.20.12:443 -> 10.10.20.15"
    Note over APP: "我明明连的是 203.0.113.25<br/>哪来的 10.10.20.12？发 RST 丢弃"
    APP-xWEB: "4. RST（握手彻底失败，表现为单向不通）"
```

图 4 同子网虚机访问浮动 IP 时缺少 Hairpin SNAT 导致的非对称回包丢弃时序

如上图所示，`web-01` 看到源 IP 是同子网邻居 `10.10.20.15`，按直连路由直接走 `br-int` 二层把 `SYN-ACK` 拍给了 `app-01`；`app-01` 协议栈一看源 IP 是陌生的 `10.10.20.12` 而非 `203.0.113.25`，当场回一个 `RST` 掐断握手，而 `qrouter` 里那条连接记录也永远停在 `[UNREPLIED]`。如果加上 Hairpin SNAT 把进入的源地址同步改写成网关 `10.10.20.1`，在 `qrouter` 里你就能看到 `conntrack -L` 里的 `REPLY` 元组乖乖指回了 `10.10.20.1`，逼着回包必须折返 `qrouter` 完成反向解地址转换：

```bash
$ ip netns exec qrouter-3c9f01b2-88aa-4e11-b2c3-aabbccddeeff conntrack -L | grep 203.0.113.25
tcp      6 431995 ESTABLISHED src=10.10.20.15 dst=203.0.113.25 sport=53210 dport=443 src=10.10.20.12 dst=10.10.20.1 sport=443 dport=53210 [ASSURED] mark=0 use=1
```

这一行同时完成了 `DNAT`（`203.0.113.25 -> 10.10.20.12`）和 `SNAT`（`10.10.20.15 -> 10.10.20.1`），一去一回都稳稳锁死了必经 `qrouter`。

另外在排障 DVR 架构时，千万别跑错宿主机查 `conntrack`：绑了浮动 IP 的虚机，其南北向 DNAT/SNAT 表项落在虚机所在计算节点的 `qrouter-*` 与 `fip-*` 命名空间里；而没有浮动 IP 的虚机主动出公网时，其多对一 SNAT 表项与端口池却落在网络节点的 `snat-*` 命名空间里。

这里面还藏着一个跨节点排查时最容易漏掉的事实：同一条虚机对外访问的 TCP 连接，其实往往会在数据路径上留下两份完全独立的 `nf_conntrack` 记录——第一份躺在这台虚机所在的计算节点根命名空间里（带 `zone=42`，供 `br-int` 或 `qbr` 上的有状态安全组查表，里面的源地址是原始私网 IP `10.10.20.15`）；第二份则躺在网络节点的 `qrouter-*` 或 `snat-*` 命名空间里（供 `POSTROUTING` SNAT 改写出口 `203.0.113.10`）。如果两边的超时时间不一致（比如计算节点保留默认 `5` 天，网络节点却调短到了 `600` 秒），或者某一次紧急清理只删了其中一边的记录，就会出现「一边显示 `ESTABLISHED`，另一边早就把包当 `+inv+trk` 扔掉了」的撕裂现场。

更有意思的是，如果你把目光切到 [[云原生/Kubernetes核心原理与架构/16 Service、EndpointSlice 与 kube-proxy——从 iptables、IPVS 到 nftables 与 eBPF LB|16 Service、EndpointSlice 与 kube-proxy]] 里的 Kubernetes `NodePort` 与 `LoadBalancer` 流量上，会发现 `externalTrafficPolicy: Cluster` 默认强制做一次 SNAT 改写源地址为节点 IP，背后的设计逻辑和 OpenStack 里的 Hairpin SNAT 如出一辙——都是为了逼迫目标节点上的回包必须折返回原入口节点完成反向解 DNAT，防止客户端收到一个陌生 Pod IP 发来的 `SYN-ACK` 后拍回 `RST`。

顺带再提一个高阶运维利器 `ct_mark`（连接标记）：无论是在 Neutron、OVN 还是 Cilium/Istio 生态里，工程师都可以把安全策略判定结果、租户归属或者 QoS 分级标记写进 `nf_conntrack` 记录的 `32` 位 `mark` 字段里，从而让一条连接后续的成千上万个报文不必重复查遍庞大的分类规则表，直接读一眼 `mark` 就完成流控和路由选路。同样地，当服务切换后端实例（尤其是无连接的 UDP 或长连接 DNAT/LVS 切流）或者发生 VRRP 主备倒换（未部署 `conntrackd` 状态同步）时，前者会因为旧映射死指老实例而部分失败，后者则会因为新主节点表项为空而触发存量 TCP 批量重置——业务恢复总是慢于 VIP 漂移那几秒到几十秒，根因正是在等旧连接重建状态。

## 五类连接异常的实战分诊：从抓包、状态分布到容量与超时规划

把安全组、`conntrack` 与 NAT 的全部齿轮拆解完之后，最后一章我们把它们收拢成一套值班室里拿到工单就能立刻执行的排查路径。

排查连接异常最忌讳一听「连不上」，就立刻闷头折腾物理交换机或者反复增删安全组规则。其实，你只要先问清楚三个区分度极高的问题——是「通与不通」还是「通但慢」、是「一直不通」还是「偶尔或空闲后不通」、是「单向」还是「双向」——五类连接异常立刻就会自己分流出来。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    START["报障：虚机业务连接异常"] --> Q1{"通但慢，还是彻底失败？"}
    Q1 -->|"通但慢"| C5["第五类：性能异常<br/>先排查 03 篇 MTU 与分片<br/>再查 hashsize 冲突与重传"]
    Q1 -->|"连接失败"| Q2{"一直失败，还是偶尔/空闲后失败？"}
    Q2 -->|"一直失败"| Q3{"服务端抓包能收到首包 SYN 吗？"}
    Q3 -->|"收不到"| C1["第一类：一直不通<br/>查安全组 fallback / 端口安全<br/>/ 路由 / 监听状态"]
    Q3 -->|"能收到且已回包"| C2["第二类：单向不通<br/>查回程路径、非对称路由<br/>Hairpin NAT、rp_filter 与 +inv"]
    Q2 -->|"偶尔或空闲后失败"| Q4{"失败发生在新建连接，<br/>还是长连接空闲之后？"}
    Q4 -->|"新建随机失败"| C3["第三类：容量或端口耗尽<br/>查 conntrack -S drop<br/>dmesg table full 与 SNAT 端口直方图"]
    Q4 -->|"空闲后或用半天中断"| C4["第四类：超时清除<br/>对比中间设备、qrouter 与内核超时<br/>及业务 Keepalive 心跳间隔"]

    classDef q fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef endn fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef warn fill:#44475a,stroke:#ffb86c,color:#f8f8f2

    class START,Q1,Q2,Q3,Q4 q
    class C1,C2,C5 endn
    class C3,C4 warn
```

图 5 基于方向性、时间分布与症状特征的五类连接异常分诊决策树

我把这五类异常的核心判据、决定性取证命令和处置方向浓缩成了下面这张对照表，供你现场速查。

| 异常类别 | 典型现象特征 | 决定性取证命令与信号 | 首要排查方向与安全处置 |
| :--- | :--- | :--- | :--- |
| 一直不通 | 从未建连成功，重试必败 | `ovs-appctl ofproto/trace` 落入 `table=71` drop 或 `table=93`；`tcpdump` 无回包或收 `RST` | 安全组白名单漏配、Port Security 防欺骗丢弃、路由不可达、`bridge-nf-call-iptables=0` 或未监听 |
| 单向不通 | 服务端有 `SYN` 与 `SYN-ACK`，客户端收不到或回 `RST` | `dpctl/dump-flows` 见 `ct_state(+inv+trk)`；`conntrack -L` 长期停在 `[UNREPLIED]` | 非对称路由、缺失 Hairpin SNAT、`rp_filter=1` 严格校验误杀回程或状态未提交 |
| 随机偶尔不通 | 存量连接正常，高峰期新建连接概率失败 | `dmesg -T \| grep nf_conntrack`；`conntrack -S` 的 `drop/insert_failed` 递增；按目标统计 SNAT 端口数 | 表满则同步扩容 `max` 与 `hashsize`；端口耗尽则开启连接池或增加出口 SNAT IP |
| 建立后或空闲中断 | 建连正常，安静数分钟后再发请求无响应或收 `RST` | `tcpdump` 见孤立 `PSH+ACK` 重传退避或突现 `RST`；对比两端与中间设备超时阈值 | 开启 TCP Keepalive 或应用心跳，且让心跳周期严格小于路径最短状态超时 |
| 通但慢 | 能传数据但延迟飙升、偶发 `5` 秒停顿 | `conntrack -S` 的 `clash_resolve` / `search_restart` 增长；`ping -M do -s 1472` | 优先按 `03` 篇排除 VXLAN MTU 黑洞与分片，再排查 `buckets` 过小引发的软中断抖动 |

光看表格还不够直观，我们连续走完三段真实的取证切片，分别代表「表满/端口耗尽」、「非对称 `rp_filter` 单向不通」和「空闲超时断连」。

第一段切片对应业务最常报的「每晚高峰连数据库 `203.0.113.200:3306` 随机超时 `5%`、重试就好，怀疑交换机丢包」。我们直接上计算节点与 `qrouter` 节点取证：

```bash
$ dmesg -T | grep -i conntrack | tail -n 3
[Mon Dec 21 00:00:14 2026] nf_conntrack: nf_conntrack: table full, dropping packet
[Mon Dec 21 00:00:15 2026] nf_conntrack: nf_conntrack: table full, dropping packet

$ conntrack -L 2>/dev/null | awk '{print $1, $4}' | sort | uniq -c | sort -nr | head -n 5
 184210 tcp SYN_SENT
  41230 tcp TIME_WAIT
  28104 tcp ESTABLISHED
   6420 udp 10.10.20.12

$ ip netns exec qrouter-3c9f01b2-88aa-4e11-b2c3-aabbccddeeff conntrack -L -p tcp --dst 203.0.113.200 --dport 3306 2>/dev/null | wc -l
9984
```

这三条命令直接把两类貌似相同的故障彻底拆开：只要 `dmesg -T` 出现了 `table full`，再看按状态聚合的结果——正常 `ESTABLISHED` 才不到 `3` 万条，反倒有 `184210` 条卡死在 `SYN_SENT`（通常是全量节点疯狂重连某台已下线的监控端点，或是遭到内网扫描）加上 `41230` 条 `TIME_WAIT`；相反，如果 `dmesg` 干干净净而 `qrouter` 里指向单一目标 `203.0.113.200:3306` 的条目逼近 `9984`（贴近定制 SNAT 端口段 `10000` 上限），那就百分之百是 SNAT 端口耗尽而非主机跟踪表满了。

第二段切片对应多网卡虚机或策略路由场景里极其狡猾的「单向不通」：服务端抓包清清楚楚发出了 `SYN-ACK`，计算节点安全组也全放行，可虚机里就是收不到。此时别忘了查内核的反向路径过滤参数 `rp_filter`：

```bash
$ sysctl net.ipv4.conf.all.rp_filter net.ipv4.conf.eth1.rp_filter
net.ipv4.conf.all.rp_filter = 1
net.ipv4.conf.eth1.rp_filter = 1

$ nstat -az IpExtInTruncatedPkts TcpExtTCPBacklogDrop | head -n 5
$ sysctl -w net.ipv4.conf.eth1.log_martians=1
$ dmesg -T | grep "martian" | tail -n 2
[Mon Dec 21 09:20:11 2026] IPv4: martian source 198.51.100.88 from 10.10.20.12, on dev eth1
```

Linux 在 `rp_filter = 1`（严格模式）下规定：凡是从 `eth1` 进来的包，内核拿它的源 IP 反查路由表，如果最优出口不是 `eth1` 而是默认网关所在的 `eth0`，内核就会把它当作伪造源地址直接静默丢弃（甚至连 `iptables` 计数器都不走）；临时打开 `log_martians=1` 后 `dmesg` 立刻抓出 `martian source`，把对应接口改回松散模式 `rp_filter = 2` 并配合策略路由即可恢复。

第三段切片则是「空闲 `10` 分钟后连接发包卡死或收到 `RST`」：我们在客户端抓包往往会看到下面这样极具辨识度的重传轨迹：

```bash
$ tcpdump -i eth0 -nn 'host 203.0.113.200 and port 3306'
10:00:01.000112 IP 10.10.20.12.49152 > 203.0.113.200.3306: Flags [P.], seq 101:145, ack 201, length 44
10:00:01.212400 IP 10.10.20.12.49152 > 203.0.113.200.3306: Flags [P.], seq 101:145, ack 201, length 44
10:00:01.628901 IP 10.10.20.12.49152 > 203.0.113.200.3306: Flags [P.], seq 101:145, ack 201, length 44
10:00:02.452110 IP 10.10.20.12.49152 > 203.0.113.200.3306: Flags [P.], seq 101:145, ack 201, length 44
```

你可以清楚看到数据包在 `0.2s -> 0.4s -> 0.8s` 按指数间隔重传同一段 `seq 101:145`，对端和中间设备却纹丝不动——这正是路径上某台防火墙已经悄悄丢弃了空闲超时的状态项、且策略为静默丢包而非回 `RST` 的铁证；解决办法不是盲目拉长宿主机 `5` 天超时，而是核实整条路径里最短的状态超时阈值（譬如 `300` 秒），然后把应用心跳或 `net.ipv4.tcp_keepalive_time` 调到明显小于该值（如 `60` 至 `120` 秒）。

把这三段取证方法推广到日常监控和变更管理里，还有三条非常值得写进团队值班手册的硬规矩。

顺便把「两份记录撕裂」这个边界再往前推半步：如果计算节点侧启用了 `openvswitch` 防火墙，而网络节点侧跑着集中式 `qrouter`，当你核对一条异常长连接时，务必同时在两处拉出 `conntrack -L` 并排对比剩余超时时间、`[ASSURED]` 标记和双向五元组是否完全吻合——在跨宿主机或跨命名空间转发场景里，任何单侧的快照都只能证明那半段路径的状态。

第一条规矩是绝不能把「盲目翻倍 `nf_conntrack_max`」当成表满故障的万能解药。如果真正的病根是一台失控脚本每秒新建几千条注定卡在 `SYN_SENT` 的死连接，那么把 `max` 从 `26` 万翻倍到 `52` 万只会让故障爆发时间往后推迟十几分钟，同时白白翻倍了 Slab 内存开销并拖慢了哈希查表速度；正确动作是先用 `conntrack -L` 按状态与目的 IP 聚合定位异常源头，再配合清理与限流止血，最后才决定是否按真实业务基线永久扩容。

第二条规矩是建立多命名空间的提前预警指标。只盯 Prometheus 的 `node_nf_conntrack_entries / node_nf_conntrack_entries_limit` 远远不够，必须同时采集 `rate(node_nf_conntrack_stat_drop[5m]) > 0`、`insert_failed`、`early_drop`、`invalid` 的实时增长速率，并且对网络节点上的每个 `qrouter-*` 和 `snat-*` 命名空间定期采样 `conntrack -C` 与活跃端口直方图——等 `[UNREPLIED]` 占比刚抬过 `20%` 时就发出趋势告警，通常能比真正 `table full` 丢包提前几十分钟抓住隐患。

第三条规矩是严格管住清理与回滚的爆炸半径。应急止血时，先用 `sysctl -a | grep nf_conntrack`、`conntrack -S` 与前十名目的 IP 聚合快照留证，再使用带精确过滤条件的 `conntrack -D -p tcp --dst 203.0.113.201 --dport 3306` 手术式摘除异常条目；绝对禁止在线上承载着多租户流量的宿主机或 `qrouter` 里随手执行全量清空命令 `conntrack -F`，因为这一刀会瞬间抹平所有正在活跃传输的 NAT 映射和已建立状态，把局部异常放大成全节点集体断网事故。

最后，我们把容量、哈希桶与超时的规划算式和变更风险收拢在一起。规划一台高并发计算或 NAT 节点的 `nf_conntrack` 参数时，可按以下基线步骤估算：`预期峰值上限 = (峰值每秒新建连接数 CPS × 平均存活时长 + 并发长连接数) × 1.5 至 2.0 余量`，随后同步设定 `hashsize = max / 4`（例如预计峰值 `50` 万并发时，规划 `max = 1048576`、`hashsize = 262144`），同时按 `count / max > 70%` 设预警、`> 85%` 设紧急告警。

```bash
# 业务低谷窗口同步扩容 max 与 hashsize，并持久化进 sysctl.d 与 modprobe.d
$ echo 262144 > /sys/module/nf_conntrack/parameters/hashsize
$ sysctl -w net.netfilter.nf_conntrack_max=1048576
$ sysctl -w net.netfilter.nf_conntrack_tcp_timeout_time_wait=60
```

在执行上述调整前，有两条极易引发次生事故的风险边界必须牢记：第一，在线改写 `/sys/module/nf_conntrack/parameters/hashsize` 会触发内核对整张哈希表的重建重散列与锁竞争，表项基数越大抖动越明显，务必选在业务低谷窗口操作并同步写入持久化配置防止重启回退；第二，调短超时（比如把 `nf_conntrack_tcp_timeout_established` 从 `432000` 秒骤降到 `300` 秒）会直接踢掉所有空闲超过 `300` 秒的存量长连接，调长超时则会反向推高内存与表项水位——**容量、哈希桶与超时三者永远是一组强耦合参数，变更的影响面覆盖整台宿主机所有租户，绝不能脱离业务空闲分布单调其中一项。**

## 总结

在今天这篇文章中，我为你详细讲解了云网络数据面里安全组、连接跟踪（`nf_conntrack`）与 NAT 的共享状态本质，以及五类连接异常的底层机制与实战分诊方法。

回顾整条推演主线，我们先从宿主机 `/proc/slabinfo`、`nf_conntrack_buckets`、`per-netns` 计数口径和 Netfilter 钩子优先级（含 `raw` 表 `NOTRACK` 旁路与 `nf_conntrack_helper` 安全默认值）出发，看清了安全组和 NAT 并非孤立功能，而是共同读写着一张带 `zone` 隔离、有容量天花板也有状态超时的内核哈希表；接着对比了 `iptables_hybrid`（含 `bridge-nf-call-iptables` 开关与 `legacy`/`nft` 双后端陷阱）、原生 OVS `ct` 流表（含 `table=71` 防欺骗校验、`remote_group_id` 展开代价与 `recirculate` 重循环）和 `nftables` 三种执法实现。

随后顺着 `conntrack -L`、`-E`、`-S` 与 `ofproto/trace` 输出，我们还原了 `[UNREPLIED]` 与 `[ASSURED]`、`RELATED` 联动 PMTUD、UDP 流超时判定、默认 `5` 天超时与中间防火墙错配、`TIME_WAIT` 复用冲突以及 `clash_resolve` 和 `search_restart` 指标；接着剖析了 `SNAT` 与 `MASQUERADE` 的取舍、ICMP 差错内嵌载荷的自动改写、五元组端口耗尽算术以及缺少 Hairpin SNAT 导致的非对称丢包；最后用五类异常分诊树、三段实战取证切片（表满/端口耗尽、`rp_filter` 非对称丢包、空闲超时重传）、精确清理纪律与耦合调参风险收束全文。

把今天的内容浓缩成一句话就是：**规则决定连接能不能建立，而 `nf_conntrack` 状态表决定这条连接在接下来的生命周期里活不活得下去、地址怎么改回、以及表满时谁先被牺牲。**在下一篇文章 [[云原生/云网络数据面与故障定位/05 DHCP、Metadata 与 cloud-init|05 DHCP、Metadata 与 cloud-init]] 中，我们将把视角从运行期的连接异常切到虚拟机刚启动的前六十秒，看一看 DHCP、Metadata 与 `cloud-init` 这条串联依赖链是如何运转、又是如何把网络故障伪装成「系统初始化失败」的。

## 参考资料

1. Linux Kernel Documentation, *Netfilter Connection Tracking Sysctl Variables* (`Documentation/networking/nf_conntrack-sysctl.rst`): https://www.kernel.org/doc/html/latest/networking/nf_conntrack-sysctl.html
2. Open vSwitch Documentation, *Connection Tracking Tutorial & Design*: https://docs.openvswitch.org/en/latest/tutorials/ovs-conntrack/
3. OpenStack Neutron Documentation, *Security Groups and OVS Firewall Driver*: https://docs.openstack.org/neutron/latest/admin/config-ovsfwdriver.html
4. Netfilter Project, *conntrack-tools Manual (`conntrack(8)`)*: https://conntrack-tools.netfilter.org/
5. IETF RFC 3022, *Traditional IP Network Address Translator (Traditional NAT)*: https://datatracker.ietf.org/doc/html/rfc3022
6. IETF RFC 4787, *Network Address Translation (NAT) Behavioral Requirements for Unicast UDP*: https://datatracker.ietf.org/doc/html/rfc4787
7. 站内关联专栏：[[云原生/OpenStack/07 Neutron 进阶——VXLAN、DVR 与安全组|07 Neutron 进阶]] · [[云原生/云网络数据面与故障定位/02 OVS 的接口、端口、流表与 datapath|02 OVS 的接口、端口、流表与 datapath]] · [[云原生/云网络数据面与故障定位/03 Overlay 网络——VXLAN-Geneve、MTU 与分片|03 Overlay 网络]] · [[云原生/云网络数据面与故障定位/05 DHCP、Metadata 与 cloud-init|05 DHCP、Metadata 与 cloud-init]]
