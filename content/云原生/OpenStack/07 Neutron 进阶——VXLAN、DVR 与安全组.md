---
title: "07 Neutron 进阶——VXLAN、DVR 与安全组"
date: 2026-12-16
tags: [OpenStack, 网络, 虚拟化, 安全, 运维]
keywords: [Neutron, VXLAN, VNI, VTEP, br-tun, L2 population, DVR, 安全组, conntrack, QoS, OVN]
aliases: [Neutron进阶, VXLAN与DVR与安全组]
---

# 07 Neutron 进阶——VXLAN、DVR 与安全组

**摘要：**

上一篇文章我们拆解了 Neutron 的控制面骨架与基础数据面链路，但在真实多租户云环境里，还有三块直接决定规模与稳定性的硬骨头留到了今天。第一块是隔离规模：成千上万个租户都想使用 `192.168.1.0/24` 时，VLAN 的 `4094` 上限立刻撞墙，VXLAN 究竟靠怎样的封装结构与 `br-tun` 双向流表换来千万级隔离，又为什么埋下了 `50` 字节的 MTU 陷阱。第二块是路由瓶颈：集中式 `qrouter` 让东西向流量绕行网络节点，DVR 如何通过「复印路由器」把路由决策推向计算节点，却又刻意把出向 SNAT 留在了网络节点。第三块是转发边界上的规则执行：安全组为什么一度必须在 `qbr` 网桥上拦截包、演进到 OVS 防火墙驱动后如何调用内核 `conntrack` 与 `zone` 隔离重叠地址，以及端口安全防欺骗和 QoS 限速方向反转分别卡在包路径的哪一跳。本文按底层报文、流表输出与真实配置逐层推演，最后给出跨主机不通与浮动 IP 排查决策路径，并对照 OVN 交代这套经典架构的演进边界与迁移权衡。

## 多租户重叠网段的死结：VLAN 4094 上限与叠加网络封装账本

今天我和你分享的主题是：Neutron 在大规模多租户场景下的三大核心进阶机制——VXLAN 叠加网络、DVR 分布式虚拟路由，以及安全组与 QoS 的数据面执法原理。

在 [[云原生/OpenStack/06 Neutron 架构——ML2、OVS 与网络命名空间|06 Neutron 架构]] 中，我们已经顺着一根虚拟网线看清了单机侧的控制面分工与数据面走线：实例发出的报文从 `tap` 设备出发，经过 `qbr`、`br-int`、`br-tun` 或者 `br-ex` 离开宿主机，网络命名空间则替 DHCP 与路由器隔开了各自独立的协议栈。

不过，当时为了先立住骨架，我们刻意绕开了三个在真实线上集群里迟早会撞上的尖锐问题。

我们先从最朴素也最棘手的第一个问题开始说起。

假设你的私有云或公有云平台上同时入驻了租户 A 和租户 B，两家业务以前在各自机房里都用着 RFC 1918 定义的私有网段 `192.168.1.0/24`，如今搬上云时，他们都希望原封不动保留网段规划和网关地址，这样迁移脚本和业务白名单一行都不用改。

站在租户视角，这个诉求再合理不过了。

可一旦放到没有叠加网络隔离的早期扁平模型（比如 `nova-network` 的经典 flat 模式）里，灾难瞬间就会爆发：全局共享的二层广播域里同时出现两个 `192.168.1.10`，哪怕其中一台机器只是发出一声普通的 ARP 广播询问网关 MAC，整个二层网络里的地址学习就会当场串台。

所以，多租户云网络必须解决的第一道底线命题就是：允许不同租户使用完全重叠的 IP 地址，同时让这些报文在共享同一套物理网卡与交换机时不发生任何串扰。

要给流量贴上「所属租户」的标记，网络行业早在 1998 年定稿的 IEEE 802.1Q 标准里就给过经典答案，那就是 VLAN（Virtual LAN，虚拟局域网）。

交换机在以太网帧头里插入一个 12 位的 VLAN ID，把不同的接入端口划分进彼此独立的广播域。

在单一企业的办公网或者几百个网段的机房里，这套机制简单、低延迟而且几乎没有额外开销。

可是只要我们把视角切到多租户云平台，一个冰冷的算术上限就会卡住咽喉：12 位二进制总共只有 `2^12 = 4096` 个取值，扣除协议保留的 `0` 和 `4095`，真正能分配给租户网络的 VLAN ID 只有 `4094` 个。

比号段上限更要命的其实是运维联动成本。使用 VLAN 隔离租户网络时，每新建一张网络，物理网络侧的接入交换机与汇聚交换机端口都必须同步放行对应的 VLAN ID，一旦集群扩容到上千个租户、数千张动态增删的子网，这种跨虚拟与物理两层的配置联动就会迅速演变成变更事故的高发区，同时所有租户的 MAC 地址还挤在物理交换机的同一张 MAC 转发表里，广播泛洪半径直接触达物理硬件边界。

为了彻底挣脱 VLAN ID 的数量天花板与交换机逐跳配置的束缚，工程界引入了 Overlay Network（叠加网络）的思想。

你可以把底层的物理网络想象成城市里的市政公路，把叠加网络想象成顺丰、京东等不同物流公司各自的包裹分拨体系：货车跑的都是同一条物理马路，但每个包裹外面都贴着一张快递面单，面单上写清了承运渠道与分拨编号，路边的交警和马路本身根本不需要拆开纸箱看里面装的是什么。

回到规范的网络术语里，这张「快递面单」就是外层隧道封装头部（Tunnel Header），而纸箱里原封不动装入的就是实例发出的原始二层以太帧。

Neutron 的 ML2 插件架构支持多种隧道封装协议，历史上出现过 GRE（Generic Routing Encapsulation，通用路由封装）、VXLAN（Virtual eXtensible LAN，虚拟可扩展局域网，RFC 7348 于 2014 年 8 月定稿）和 Geneve（Generic Network Virtualization Encapsulation，通用网络虚拟化封装，RFC 8926 于 2020 年 5 月定稿），我把它们连同 802.1Q VLAN 放在同一张表里做了一次横向对照。

| 维度 | IEEE 802.1Q VLAN | GRE（IP 协议号 47） | VXLAN（RFC 7348） | Geneve（RFC 8926） |
| :--- | :--- | :--- | :--- | :--- |
| 外层承载协议 | 以太网帧头内嵌 Tag | IP 协议号 `47` | UDP 目的端口 `4789` | UDP 目的端口 `6081` |
| 网络标识空间 | 12 位（可用 `4094`） | 无标准字段（依赖 Key 扩展，最多 32 位） | 24 位 VNI（约 `1677` 万） | 24 位 VNI + 可变长 TLV 选项 |
| IPv4 单包封装开销 | `4` 字节 | `42` 字节（含 Key 字段） | `50` 字节（无外层 VLAN） | 至少 `50` 字节（随 TLV 增长） |
| ECMP 哈希均衡度 | 原生二层转发 | 较差（无外层端口字段） | 较好（源 UDP 端口可哈希） | 较好（源 UDP 端口可哈希） |
| 物理交换机联动 | 必须逐跳放行 VLAN | 仅需 VTEP 间 IP 可达 | 仅需 VTEP 间 IP 可达 | 仅需 VTEP 间 IP 可达 |
| 生态定位 | Provider 网络与存量环境 | 早期隧道存量方案 | 经典 Neutron 生产主流 | OVN 默认封装协议 |

从上面这张表里，不难看出 VXLAN 能够成为 Neutron 经典时代事实标准的两大关键原因。

第一个原因是 24 位 VNI（VXLAN Network Identifier，VXLAN 网络标识）提供了 `2^24 = 16,777,216` 个理论取值，把隔离空间一口气放大了约四个数量级，同时把 VLAN 时代的物理逐跳配置简化成了「宿主机隧道端点之间 IP 可达」。

第二个容易被忽视的原因藏在「ECMP 哈希均衡度」这一行里。

现代数据中心 Spine-Leaf 架构普遍依赖 ECMP（Equal-Cost Multi-Path，等价多路径）在多条上联链路间分担流量，交换机做哈希分流时通常会取五元组（源 IP、目的 IP、协议、源端口、目的端口）。

GRE 直接封装在 IP 层上，根本没有外层端口字段，结果两台宿主机之间的所有租户大流量全被哈希进同一条物理链路造成局部拥塞；而 VXLAN 借用外层 UDP 报文，让封装方可以根据内层帧特征动态计算外层 UDP 源端口，从而把同一对宿主机之间的多条连接均匀打散到所有物理上联链路上。

接下来，我们把一个 VXLAN 封装好的数据帧彻底剖开，看看它在离开计算节点网卡那一刻究竟长什么模样。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    ETH["外层以太网头<br/>14 字节"] --> IP["外层 IPv4 头<br/>20 字节<br/>(源/目的 VTEP IP)"]
    IP --> UDP["外层 UDP 头<br/>8 字节<br/>(目的端口 4789)"]
    UDP --> VXLAN["VXLAN 头<br/>8 字节<br/>(24 位 VNI + Flags)"]
    VXLAN --> INNER["原始以太帧载荷<br/>(实例发出的完整二层帧<br/>默认 MTU 最大 1450+14 字节)"]

    classDef outer fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef tun fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef inner fill:#44475a,stroke:#8be9fd,color:#f8f8f2

    class ETH,IP,UDP outer
    class VXLAN tun
    class INNER inner
```

图 1 VXLAN 在 IPv4 物理网络（无外层 VLAN Tag）下的逐层封装结构与字节账单

如上图所示，实例发出的完整原始以太帧进入 VTEP（VXLAN Tunnel Endpoint，VXLAN 隧道端点）后，会被由内向外依次套上四段固定头部：8 字节 VXLAN 头（内含 8 位 Flags、24 位保留位、24 位 VNI 和 8 位保留位）、8 字节 UDP 头（IANA 官方注册目的端口为 `4789`，而早期 Linux 内核未定稿前的实现曾用过 `8472`，读老文档时一定要留心）、20 字节外层 IPv4 头（记录源和目的两台宿主机的 VTEP IP），以及 14 字节外层以太网帧头。

**把 `14 + 20 + 8 + 8` 加起来，正好就是 VXLAN 在无外层 VLAN 的 IPv4 物理网络下多出来的 `50` 字节固定封装开销。**

这里需要特别补充两个常被遗漏的硬件边界：如果底层物理隧道网络本身还带有 802.1Q VLAN Tag，外层以太网头会增加 `4` 字节变成 `54` 字节；如果集群的隧道 Underlay 采用的是 IPv6 地址，外层 IP 头会从 `20` 字节涨到 `40` 字节，总封装开销就会直接攀升到 `70` 字节。

现在，我们可以顺理成章地算出那笔让无数线上团队踩过坑的 MTU（Maximum Transmission Unit，最大传输单元）账单了。

假设底层物理网络交换机和宿主机物理网卡的默认 MTU 都是 `1500` 字节，而虚拟机内的 `eth0` 也沿用了默认的 `1500` 字节；当虚拟机发送一个满尺寸的 `1500` 字节 IP 包（加上 14 字节二层以太帧头共 1514 字节）到达宿主机 VTEP 后，套上 50 字节外层壳，外层 IP 报文总长度就会变成 `1550` 字节（含外层以太网头共 `1564` 字节），直接超出物理网络 `1500` 字节的上限。

超标之后的结果非常隐蔽：如果路径上的交换机或者 DF（Don't Fragment，禁止分片）标志拦截了超长包，小数据包（比如 ICMP `ping`、SSH 敲命令、TCP 三次握手）因为长度远小于 `1450` 字节所以畅通无阻，而大包（比如拉取镜像、SCP 传大文件、TLS 握手携带大证书链）却会被静默丢弃或者卡死在传输中途；如果你没把这 `50` 字节算在心里，排障时很容易被「ping 得通」的假象带偏，误以为网络层没问题而去业务代码里兜圈子。

要彻底根治这个 MTU 悬崖，工程上只有两条路线：第一条是把全链路物理交换机、宿主机物理网卡与隧道网卡统一抬高到 Jumbo Frame（巨型帧，比如 MTU `9000`），让实例侧安心保持 `1500` 字节且顺便降低每秒包处理压力；第二条是在物理网络无法调整时，通过 Neutron 配置扣减 `50` 字节开销，把租户网络的默认 MTU 降为 `1450` 字节，由 DHCP 服务自动下发给虚拟机。

我们来看一段典型的 ML2 与 OVS Agent 关键配置片段，这几行参数同时掌管着 VNI 号段分配和 MTU 自动推导：

```ini
# /etc/neutron/neutron.conf
[DEFAULT]
global_physnet_mtu = 1500

# /etc/neutron/plugins/ml2/ml2_conf.ini
[ml2]
type_drivers = flat,vlan,vxlan
tenant_network_types = vxlan,vlan
path_mtu = 1500

[ml2_type_vxlan]
vni_ranges = 1001:10000
```

这段配置里，`global_physnet_mtu` 声明了物理网络的基准 MTU，`path_mtu` 声明了隧道端点之间路径的真实 MTU，Neutron 启动后会自动用 `path_mtu` 减去所选隧道协议的固定开销（VXLAN IPv4 减去 `50`），计算出租户网络 MTU 为 `1450` 并通过 DHCP 选项 26（Interface MTU）推给实例；而 `vni_ranges = 1001:10000` 则划出了控制面允许自动分配的 VNI 号段池。

这里 `tenant_network_types = vxlan,vlan` 顺带展示了生产里非常常见的混合部署策略：租户网络优先使用 VXLAN 号段实现无交换机联动的隔离，若号段池告急或遇到需要对接物理设备的特殊业务，也可让管理员显式创建 Provider VLAN 网络直接透传物理 VLAN ID；排障时第一刀永远是先执行 `openstack network show` 看清这张网络到底属于隧道类型还是 VLAN 类型，因为两者的抓包点完全不同。

```bash
$ openstack network show net-tenant-a -c provider:network_type -c provider:segmentation_id -c mtu
+---------------------------+---------+
| Field                     | Value   |
+---------------------------+---------+
| mtu                       | 1450    |
| provider:network_type     | vxlan   |
| provider:segmentation_id  | 1001    |
+---------------------------+---------+
```

从上面这三行返回字段里，你可以直观验证 Neutron 的自动推导是否已经生效：`provider:network_type` 为 `vxlan`，分配到的全局 VNI `segmentation_id` 为 `1001`，而 `mtu` 已经准确从 `1500` 扣减 `50` 字节降到了 `1450`。如果这里看到的 `mtu` 仍然是 `1500`，或者虚拟机内部 `ip addr` 看到的还是 `1500`，就说明控制面配置或 DHCP 选项下发环节已经埋下了大包黑洞。

再顺带解释一句刚才提到的 ECMP 哈希熵机制：现代 Linux 内核的 VXLAN 驱动在封装外层 UDP 报文时，并不会固定填一个源端口，而是把内层以太帧的源目的 MAC、IP 与 TCP/UDP 端口做一次哈希，映射进临时端口段（通常是 `49152` 到 `65535`）作为外层 UDP 源端口，同时保持目的端口恒定为 `4789`；这样物理交换机只要对五元组做哈希，同一对宿主机上的成百上千条虚拟机连接就会被自然摊平到多条 Spine-Leaf 上联链路上，既避免了单条物理链路的拥塞，又保证同一条 TCP 流的所有包落进同一条路径而不会乱序。

需要注意的是，在真实生产环境里，号段耗尽往往不是 `1677` 万协议空间不够用，而是 `vni_ranges` 人为划得太窄，或者两套互相连通的测试/生产环境不小心配了重叠的 VNI 段却没有做物理隔离；至于 MTU 是否真的在虚拟机和整条物理路径上生效，最可靠的端到端验真方法是在虚拟机内执行下面这条禁止分片测试命令：

```bash
# 实例 MTU=1450 时，ICMP 数据载荷上限为 1450 - 20(IP) - 8(ICMP) = 1422
$ ping -M do -s 1422 -c 3 192.168.1.20
PING 192.168.1.20 (192.168.1.20) 1422(1450) bytes of data.
1430 bytes from 192.168.1.20: icmp_seq=1 ttl=64 time=0.68 ms
```

请一定看清括号里的 `1422(1450) bytes of data` 这一行数字，这里藏着很多老教程都会写错的算术细节：`-s` 参数指定的是 ICMP 报文的数据载荷长度，加上 8 字节 ICMP 头和 20 字节 IPv4 头之后才是整包 IP 长度；如果实例 MTU 是 `1450`，顶格不分的测试值应当是 `1422` 而非 `1450`（用 `-s 1450` 会生成 `1478` 字节的 IP 包，哪怕在配置完全正确的 `1450` MTU 链路上也会直接报 `Frag needed`）。

最后别忘了还有一条关于 VXLAN 性能与边界的账：软件 VTEP 意味着每个跨节点报文都要在宿主机 CPU 上多做一次加解封操作，这在高 PPS（Packets Per Second，每秒包数）的小包 RPC 场景里会明显吃掉宿主机算力；同时 VXLAN 只提供二层隔离，两个不同 VNI 的租户网络之间默认完全不可见，想要跨子网或跨网段通信，依然必须架设三层虚拟路由器，我们后面很快就会讲到它。

## 揭开 br-tun 的流表面纱：双向翻译、泛洪治理与 L2 population

明白了 VXLAN 报文的外壳结构，接下来我们钻进计算节点内部，看看 Neutron 的 Open vSwitch Agent 究竟是怎么操控 `br-tun` 网桥完成封装、解封装与跨节点泛洪治理的。

在 [[云原生/OpenStack/06 Neutron 架构——ML2、OVS 与网络命名空间|06 Neutron 架构]] 里我们提到过一个非常关键的设计：为了突破单个节点上 `br-int` 的二层隔离需求，同时避免把全局 VNI 直接混进本机端口标签里，Neutron 为每张落到某台宿主机上的租户网络临时分配了一个仅本机有效的 `local VLAN ID`（范围 1 到 4094）。

也就是说，同一张属于租户 A、VNI 为 `1000`（十六进制 `0x3e8`）的网络，在计算节点 A 上对应的本地 VLAN 可能是 `42`，而在计算节点 B 上对应的本地 VLAN 可能是 `51`；这并不冲突，因为负责在 `br-int` 与物理网络之间接驳的 `br-tun` 网桥，本质上就是一张「本地 VLAN 与全局 VNI」之间的双向翻译表。

我们直接在一台真实的 Neutron 计算节点上先看一眼 `ovs-vsctl show` 里的隧道接口配置，再执行 `ovs-ofctl dump-flows br-tun` 把最核心的几条流表规则抓出来逐行读懂：

```bash
$ ovs-vsctl show | grep -A 6 "vxlan-0a000002"
        Port vxlan-0a000002
            Interface vxlan-0a000002
                type: vxlan
                options: {df_default="true", in_key=flow, local_ip="10.0.0.1", out_key=flow, remote_ip="10.0.0.2"}

$ ovs-ofctl dump-flows br-tun | grep -E "table=(0|4|10|20|21|22)"
 table=0, priority=1,in_port="patch-int" actions=resubmit(,2)
 table=0, priority=1,in_port="vxlan-0a000002" actions=resubmit(,4)
 table=4, priority=1,tun_id=0x3e8 actions=mod_vlan_vid:42,resubmit(,10)
 table=10, priority=1 actions=learn(table=20,hard_timeout=300,priority=1,cookie=...,NXM_OF_VLAN_TCI[0..11],NXM_OF_ETH_DST[]=NXM_OF_ETH_SRC[],load:0->NXM_OF_VLAN_TCI[],load:NXM_NX_TUN_ID[]->NXM_NX_TUN_ID[],output:OXM_OF_IN_PORT[]),output:"patch-int"
 table=20, priority=2,dl_vlan=42,dl_dst=fa:16:3e:88:11:22 actions=strip_vlan,load:0x3e8->NXM_NX_TUN_ID[],output:"vxlan-0a000002"
 table=21, priority=1,arp,dl_vlan=42,arp_tpa=192.168.1.20 actions=load:0x2->NXM_OF_ARP_OP[],move:NXM_NX_ARP_SHA[]->NXM_NX_ARP_THA[],move:NXM_OF_ARP_SPA[]->NXM_OF_ARP_TPA[],load:0xfa163e881122->NXM_NX_ARP_SHA[],load:0xc0a80114->NXM_OF_ARP_SPA[],IN_PORT
 table=22, priority=1,dl_vlan=42 actions=strip_vlan,load:0x3e8->NXM_NX_TUN_ID[],output:"vxlan-0a000002",output:"vxlan-0a000003"
```

先留意 `ovs-vsctl show` 里的两个极其实用的选项：`in_key=flow` 与 `out_key=flow`，它代表这是一个基于流表驱动的隧道端口，也就是说计算节点 A 到计算节点 B 之间无论同时跑着 10 张还是 5000 张不同租户的 VXLAN 网络，宿主机上都只需要维护 `vxlan-0a000002` 这一个虚拟端口，具体封装或匹配哪个 VNI 完全交给 OpenFlow 流表动态决定；而 `df_default="true"` 则让外层 IPv4 报文默认置上 DF 禁止分片位，这也解释了为什么一旦物理 MTU 不够，超长包往往不会偷偷分片而是直接触发丢包或 ICMP Fragmentation Needed。

接着看下面 `br-tun` 的流表输出，它浓缩了整个 Neutron OVS 隧道转发的精华，我们可以按流水线的顺序把每一张表的作用彻底拆穿：

- `table=0` 是总分拣口：从本机 `patch-int` 进来的出向报文全部送往 `table=2`（再由 `table=2` 区分单播和广播后分别送往 `table=20` 或 `table=22`）；而从对端隧道口 `vxlan-0a000002`（注意后缀是十六进制 IP，即 `10.0.0.2`）进来的入向封装报文则全部送往 `table=4`。
- `table=4` 负责入向解封后的身份翻译：只要看到报文的 `tun_id`（即 VNI）等于 `0x3e8`（十进制 `1000`），就打上本节点对应的本地 VLAN `42`，然后交给 `table=10`。
- `table=10` 藏着一个非常巧妙的动态自学习机制：它在把解封后的帧送往 `patch-int` 的同时，利用 `learn(...)` 动作自动往 `table=20` 里插入一条生命周期 `300` 秒的回程单播转发规则，记住「刚才那个源 MAC 是从 `vxlan-0a000002` 进来的」，这样回包就不用再泛洪了。
- `table=20` 负责出向单播直达：匹配到本地 VLAN `42` 且目的 MAC 是 `fa:16:3e:88:11:22` 时，直接剥掉本地 VLAN Tag（`strip_vlan`）、写入全局 VNI `0x3e8`、从指向 `10.0.0.2` 的隧道端口发出去。
- `table=21` 和 `table=22` 则分别对应控制面代答与泛洪兜底：前者的 `arp_responder` 规则会直接把 ARP 请求原地改写成 ARP 应答发回 `IN_PORT`；后者则负责把确实需要广播的报文复制后逐个发往所有对端 VTEP。

为了让你把上面几张表在出向与入向两个方向上的配合看得更清楚，我画出了下面这张 `br-tun` 流水线与控制面 `l2population` 联动图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    subgraph CTRL["控制面：neutron-server 与 L2 population"]
        L2POP["L2 population 机制驱动<br/>广播 MAC / IP / VTEP 映射"]
    end

    subgraph BRTUN["计算节点 A：br-tun 流水线"]
        T0["table=0 分拣口"]
        T2["table=2 单播/泛洪分流"]
        T20["table=20 单播查表<br/>strip_vlan + set VNI 0x3e8"]
        T21["table=21 ARP 代答<br/>原地回复目标 MAC"]
        T22["table=22 头端复制<br/>逐个单播发往对端 VTEP"]
        T4["table=4 入向翻译<br/>VNI 0x3e8 -> local VLAN 42"]
        T10["table=10 自动学习<br/>learn 回程规则写入 table=20"]
    end

    PATCH["patch-int<br/>(连接 br-int)"] --> T0
    T0 -->|"来自本机"| T2
    T2 -->|"单播"| T20
    T2 -->|"ARP 请求"| T21
    T2 -->|"BUM 泛洪"| T22
    T21 -.->|"原地应答回 IN_PORT"| PATCH
    VXLAN["vxlan-* 隧道口<br/>(UDP 4789)"] --> T0
    T0 -->|"来自对端"| T4
    T4 --> T10
    T10 --> PATCH
    T20 --> VXLAN
    T22 --> VXLAN
    L2POP -.->|"预先灌入 FDB 与代答流表"| T20
    L2POP -.->|"预先灌入 ARP 应答规则"| T21

    classDef ctrl fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef tbl fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef io fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class L2POP ctrl
    class T0,T2,T4,T10,T20,T21,T22 tbl
    class PATCH,VXLAN io
```

图 2 Neutron OVS `br-tun` 多级流表转发流水线与 `l2population` 预置表项机制

从上图中不难看出，真正让 VXLAN 网络在大规模集群里保持清爽运转的关键，是右侧 `table=21` 和 `table=22` 所解决的那道老难题——BUM（Broadcast、Unknown unicast、Multicast，广播、未知单播与组播）泛洪流量怎么传。

在传统物理交换机里，实例 A 刚启动时发出的 ARP 广播「谁是 `192.168.1.20`？」会被交换机向所有同 VLAN 端口复制一遍；可在没有物理二层相连的叠加网络世界里，VTEP 只知道 IP，根本不知道还有哪些宿主机上也住着同一张 VXLAN 网络的邻居。

理论上有两种办法来补齐广播语义。第一种是组播复制，让所有挂载了同一 VNI 的 VTEP 加入同一个物理组播组，靠物理交换机开启 PIM 组播路由来替宿主机复制报文；这种做法虽然省了宿主机 CPU，但在绝大多数企业数据中心里，要求全网三层交换机端到端打开组播几乎是不现实的奢望。

第二种就是 Neutron OVS 默认选用的头端复制（Head-End Replication）：每台计算节点的 `br-tun` 自己维护一份「同网络所有对端 VTEP」的清单，遇到需要泛洪的广播帧时，在 `table=22` 里像发群发邮件一样复制 N 份、逐个单播封装发给每一台对端宿主机。

不过，头端复制有一个非常隐蔽的控制面依赖：对端 VTEP 列表完全依赖各节点上的 L2 Agent 通过 RabbitMQ 向 `neutron-server` 同步心跳与端口状态。一旦某个新计算节点上的 `openvswitch-agent` 假死或者消息队列出现短暂积压，其他节点的 `table=22` 里就会漏掉这台机器，线上表现就是「存量虚机单播流量看起来完全正常，但新虚机发出的 DHCP 广播石沉大海，怎么也拿不到 IP」。

哪怕对端列表完全准确，头端复制还有一笔随规模放大的算力账：一张横跨 200 台宿主机的租户网络里，99% 的 ARP 请求其实只关心某一台特定宿主机上的目标 IP，把它复制 199 份发到物理网络里纯属无谓浪费。

这正是 Neutron 在 ML2 机制驱动里引入 `l2population`（配合 `arp_responder = True`）的原因。它本身不转发任何一个数据包，只做一件非常聪明的事情：利用控制面已经掌握的「每个端口的 MAC、IP 与所在宿主机 VTEP IP」先验全局知识，提前通过消息队列把这些映射推给所有相关计算节点，直接在源头节点的 `table=20` 里填好精确的 FDB（Forwarding Database，转发数据库）单播表项，同时在 `table=21` 里种下本地 ARP 代答规则。

你可以这样体会 `l2population` 的工程取舍：它没有费尽心思去优化「怎么把广播转发得更快」，而是用控制面的确定性知识让绝大部分广播根本不必离开源宿主机；这跟数据库用索引消灭全表扫描、CDN 用预取减少回源其实是同一种系统哲学。

不过，提前缓存控制面知识永远伴随一个对称的新故障面——缓存陈旧。线上最经典的症状就是虚拟机热迁移完成后瞬间失联，而你登录宿主机或虚拟机随便 `ping` 一声网关（强制触发控制面事件或邻居重新解析）又奇迹般恢复；这种「迁移后单向断连」的幕后黑手，往往就是 `l2population` 通知延迟或某个节点的 `table=21` 残留了旧 VTEP 映射。

当你在排查这类「同网段刚迁移的虚机突然失联」故障时，最快的实证手段是直接比对源端与邻近节点的 `table=20` 与 `table=21` 流表条目，看目的 MAC `fa:16:3e:88:11:22` 指向的 `output:` 隧道端口是不是还停留在迁移前的旧宿主机 IP 上；与此同时也要在 `/etc/neutron/plugins/ml2/openvswitch_agent.ini` 里核对 `[agent]` 段是否同时开启了 `l2_population = True`、`arp_responder = True` 与 `tunnel_types = vxlan`，因为只要某一台节点漏开了配置，整张网络的泛洪与代答行为就会出现难以察觉的不一致。

走完这一节，我们顺手把一次跨节点通信的完整路径在脑海里闭环一遍：节点 A 上的实例 A（`192.168.1.10`，VNI `1000`）访问节点 B 上的实例 B（`192.168.1.20`），若 `l2population` 已生效，ARP 请求直接在节点 A 的 `br-tun` `table=21` 获得本地代答；随后实例 A 发出的二层以太帧经 `tap`、`br-int` 被打上本地 VLAN `42`，`br-tun` 的 `table=20` 剥掉 `42`、套上 VNI `1000` 和发往 `10.0.0.2` 的 UDP `4789` 外壳；物理网络按普通 IP/UDP 报文将其送到节点 B；节点 B 的 `br-tun` `table=4` 解封装并按自身映射打上本地 VLAN `51` 交回 `br-int`；最终实例 B 收到的，是一帧 TTL 未减、源目的 MAC 未变的完整原始以太帧。

**从虚拟机视角看，中间那张庞大的物理网络仿佛彻底不存在，这就是二层叠加网络对上层交付的透明性契约。**

## 为什么把路由器复印到每台计算节点：集中式路由与 DVR 分布式路由

VXLAN 与 `br-tun` 漂亮地解决了同一个二层子网里的跨主机通信问题，可一旦业务架构拆分成 Web 子网（`10.0.1.0/24`）和数据库子网（`10.0.2.0/24`），或者虚拟机需要访问外部公网，单靠 VNI 的二层隔离就不够用了，我们必须引入三层虚拟路由器。

在 Neutron 早期的经典架构（至今仍作为可选的 `legacy` 模式保留）里，答案非常直观：集中式路由。所有租户创建的虚拟路由器，都以一个个 `qrouter-<router-id>` 网络命名空间的形式，集中部署在专门的网络节点（Network Node）上，由那里的 `neutron-l3-agent` 统一管理。

在集群规模不大、只有十几台计算节点的时候，集中式路由其实很好用：所有路由表、iptables NAT 规则、浮动 IP 绑定关系全收拢在同一台或几台网络节点上，排查问题只要登上一台机器进一个命名空间就能看清全局。

但随着集群扩容到几十上百台节点、微服务之间的东西向调用猛增，集中式路由的两个结构性瓶颈立刻暴露无遗：

- 东西向流量严重绕行：哪怕 Web 虚机和 DB 虚机就并排跑在同一台物理计算节点上，只因它们分属两个不同子网，所有数据包都必须先经过 VXLAN 隧道发去千里之外的网络节点 `qrouter` 里做一次路由决策，然后再通过隧道原路折返回到同一台计算节点；带宽占用翻倍，延迟凭空多出两跳。
- 南北向带宽与故障半径全部卡在单点：全集群所有带浮动 IP 的公网入向 DNAT 流量，以及所有无浮动 IP 虚机的出向 SNAT 流量，统统挤过网络节点的那几张物理网卡，网络节点的 CPU 转发上限与网卡吞吐直接决定了整朵云的天花板。

这就好比一座大城市里不管多大的社区，全城只设了一家总邮局：就算寄信人和收信人住在同一栋居民楼的上下层，信件也必须先拉回总邮局盖章分拣再送回这栋楼，一旦总邮局排队爆仓或者失火，整座城市的通信就会全面瘫痪。

为了卸掉这个枷锁，OpenStack 社区在 Juno 版本（2014 年）引入、并在 Kilo 版本（2015 年）逐步打磨成熟了 DVR（Distributed Virtual Router，分布式虚拟路由）。

DVR 背后的实现思路一点也不晦涩，它并没有在计算节点之间跑起复杂的 BGP 或 OSPF 分布式路由协议，而是采用了一种极其务实的办法：**把原本独居网络节点的虚拟路由器功能拆开，按需「复印」到每一台承载了该子网实例的计算节点上。**

我把集中式路由和 DVR 两种架构在东西向与南北向三条流量路径上的差异画在了下面这张对照图里。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph LEG["集中式路由（legacy 模式）"]
        LA["计算节点 A<br/>子网 1 实例 A"] -->|"东西向绕行隧道"| LNN["网络节点<br/>qrouter 唯一路由点<br/>(DNAT + SNAT + 东西向)"]
        LB["计算节点 B<br/>子网 2 实例 B"] -->|"东西向绕行隧道"| LNN
        LNN -->|"南北向集中"| LEXT["外部网络"]
    end

    subgraph DVR["DVR 分布式虚拟路由"]
        DA["计算节点 A<br/>qrouter 副本 + fip 命名空间<br/>实例 A (有浮动 IP)"] <-->|"东西向路由后隧道直达<br/>(TTL 已减 1)"| DB["计算节点 B<br/>qrouter 副本<br/>实例 B (无浮动 IP)"]
        DA -->|"有浮动 IP：本地 DNAT<br/>经本地 br-ex 出入"| DEXT["外部网络"]
        DB -->|"无浮动 IP：出网送往网络节点"| SNAT["网络节点 (dvr_snat)<br/>snat 集中式出口命名空间"]
        SNAT --> DEXT
    end

    classDef comp fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef net fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef ext fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class LA,LB,DA,DB comp
    class LNN,SNAT net
    class LEXT,DEXT ext
```

图 3 集中式路由（legacy）与 DVR 分布式路由在东西向及南北向流量路径上的拓扑对比

如上图所示，启用 DVR 之后，计算节点上的 `l3-agent`（配置 `agent_mode = dvr`）不再只是旁观者，它会根据本节点承载的租户端口情况，自动拉起两种关键命名空间：一是每台相关路由器对应的 `qrouter-<router-id>` 副本，二是供本地拥有浮动 IP 的实例直接对接外部物理网桥 `br-ex` 的 `fip-<ext-net-id>` 命名空间。

这里要顺手勘误一个不少老资料里容易混淆的细节：计算节点上的 DVR 路由器命名空间名字依然叫 `qrouter-<router-id>`（并不会改成 `qrtr-`），真正的区别在于它搭配了负责外部三层互通的 `fip-<ext-net-id>` 命名空间，而网络节点（配置 `agent_mode = dvr_snat`）上除了维护可能需要的路由器副本外，还会专门拉起一个负责集中式 SNAT 的 `snat-<router-id>` 命名空间。

```ini
# 计算节点 /etc/neutron/l3_agent.ini
[DEFAULT]
agent_mode = dvr
interface_driver = openvswitch

# 网络节点 /etc/neutron/l3_agent.ini
[DEFAULT]
agent_mode = dvr_snat
interface_driver = openvswitch
```

这组配置清晰地划定了两类节点的分工边界：`dvr` 模式只负责本地东西向转发与浮动 IP 的就地 DNAT/SNAT，绝不主动接管无浮动 IP 实例的集中出网；`dvr_snat` 模式则额外承担 `snat-<router-id>` 命名空间的托管责任。顺带提一句，后来在社区演进中也出现过针对特定规模的 `dvr_no_external`（允许没有公网网卡 `br-ex` 的计算节点参与纯东西向分布式路由，而把浮动 IP 仍绕回网络节点）以及试图借助 BGP 公告把 SNAT 也分散出去的探索，但在线上集群里，最常见的稳态组合依然是「计算节点 `dvr` + 网络节点 `dvr_snat`」。

我们直接在一台开启了 DVR 的计算节点上用 `ip netns` 查验一下实际生成的命名空间与路由策略：

```bash
$ ip netns list
fip-7b1e2a9c-44d1-4f88-9e2a-112233445566 (id: 2)
qrouter-3c9f01b2-88aa-4e11-b2c3-aabbccddeeff (id: 1)

$ ip netns exec qrouter-3c9f01b2-88aa-4e11-b2c3-aabbccddeeff ip rule list
0:      from all lookup local
32766:  from all lookup main
32767:  from all lookup default
57481:  from 10.0.1.10 lookup 16   # 带浮动 IP 实例的源地址策略路由 -> fip 命名空间

$ ip netns exec qrouter-3c9f01b2-88aa-4e11-b2c3-aabbccddeeff ip route show table 16
default via 169.254.106.113 dev rfp-3c9f01b2-8
```

请注意上面 `ip rule list` 输出的最后一条规则与 `table 16` 的默认路由：它极其精准地揭示了 DVR 在南北向处理上的巧妙分流。

对于东西向跨子网流量，同宿主机上子网 1 的实例 A 访问子网 2 的实例 B，包进入本节点 `qrouter` 查 `main` 表直接路由转发进子网 2，全程一字节都不出物理网卡；跨宿主机访问时，源节点的 `qrouter` 就地完成三层路由（IP 头的 TTL 减 1、源目的 MAC 改写为路由器网关与目标虚机 MAC），随后经隧道直达目的宿主机。

而到了南北向流量这里，DVR 的设计者展现出了一种非常克制的工程智慧，没有搞一刀切的全分布：

- 入向与带浮动 IP 的南北向流量完全分布式化：假设实例 A（`10.0.1.10`）绑定了浮动 IP，它的流量会被 `ip rule` 中的策略路由 `from 10.0.1.10 lookup 16` 送过 `rfp-*` 与 `fpr-*` 这对 veth 虚拟网卡，交进本机的 `fip-*` 命名空间，由该命名空间在外部网桥 `br-ex` 上代答浮动 IP 对应的 ARP 并完成公网地址转发，全程彻底绕开网络节点（注意 `169.254.106.113` 只是本地 `qrouter` 与 `fip` 命名空间之间的内部链路本地互联地址，绝不离开这台宿主机）。
- 无浮动 IP 实例的主动出网流量默认保留集中式 SNAT：像实例 B 这样没有绑定浮动 IP 的机器访问外部软件源时，源节点的 `qrouter` 会把包送往网络节点上的 `snat-<router-id>` 命名空间，在那里把源 IP 统一改写成该路由器对外的固定网关公网 IP 后再发往外网。

为什么不顺手把 SNAT 也一并下放到每台计算节点呢？其实原因一点也不玄妙：SNAT 需要一个全局唯一且长期稳定的公网出口地址，如果每台计算节点各自拿着不同的出口 IP 做 SNAT，同一批虚机或迁移后的虚机出网源 IP 就会到处漂移，对端防火墙的白名单、会话保持和合规审计日志会瞬间全盘失效。**集中式 SNAT 是典型的用少量集中带宽代价，换取全局公网出口地址语义稳定性的取舍。**

不过，DVR 绝不是没有账单的免费午餐，它把网络节点的单点性能压力卸载掉了，却把好几笔新科目记在了运维的账本上：

- 状态副本成倍膨胀：过去一台路由器只有一份命名空间、一份路由表和一份 NAT 规则，开启 DVR 后如果 100 台计算节点都运行着该子网的虚机，这台路由器就会在 100 台节点上各留一份副本，排障起点从「永远登网络节点看 `qrouter`」变成了「先确认流量方向，再登具体某台计算节点」。
- 配置收敛延迟与中间态：给路由器挂载新子网或改写路由规则时，变更必须经消息队列分发给全部相关计算节点，收敛速度受最慢那台节点制约，变更窗口里短暂出现「部分节点通、部分节点不通」的概率明显上升。
- 强依赖链条变长：DVR 的东西向直达与本地 ARP 处理高度依赖 `l2population` 同步地址信息，同时要求每台计算节点都部署并保活 `l3-agent`（且需要配置直连外部网络的物理网桥 `br-ex`，哪怕上面没有浮动 IP 也要提前规划好隧道或外部连接）；此外，如果环境中还叠加了使用 VRRP（`keepalived`）保护网络节点集中出口的 HA Router，组合后的故障状态矩阵会更加复杂。

> [!warning] 注意：开启 DVR 之前的三个硬性前置核对
> 第一，确认所有计算节点的 `neutron-l3-agent` 已按 `agent_mode = dvr` 模式正确部署且心跳正常，少一台节点就少一块路由能力，而网络节点则需设为 `dvr_snat`；第二，确认 ML2 已经启用 `l2population` 并打开 ARP 代答，否则跨子网直达会退化成无谓泛洪；第三，确认所有计算节点之间互联的隧道网络 MTU 已经完成压测校验，因为 DVR 把大量原本集中在网络节点方向的流量改造成了全集群点对点的东西向隧道流量，MTU 缺陷的爆炸半径会瞬间覆盖整个集群。

这里也顺带回答一个常被问起的边界概念：DVR 和 HA Router 不是二选一的替代关系。DVR 解决的是「吞吐瓶颈与东西向绕行」，HA Router（基于 VRRP 协议在多台网络节点间选主）解决的是「网络节点进程单点宕机导致路由器失联」；两者各自守着一条战线，在生产环境里经常组合使用（计算节点负责分布式东西向和浮动 IP，网络节点上的 `snat-*` 命名空间用 HA 多活保护）。

## 包路径上的执法岗亭：安全组、conntrack、端口安全与 QoS 边界

打通了二层隧道和三层路由，数据包已经能够在整朵云里自由奔跑了；接下来我们必须面对多租户网络里最敏感的另一个问题——怎么拦住不该放行的流量，以及怎么防止单个吵闹邻居打满整张宿主机物理网卡。

我们先从安全组（Security Group）的规则注入位置说起。

如果你翻阅 Neutron 经典的 ML2/OVS 架构资料，一定曾对 `tap` 和 `br-int` 中间夹着的那个 Linux 网桥 `qbr<port-id>` 感到过困惑：既然都已经有了性能很强的 Open vSwitch，为什么非要多此一举在中间插进一个 Linux Bridge，平白无故给每个进出虚机的报文多增加两跳开销呢？

其实答案藏在 Linux 内核的数据面转发路径里。经典的 `iptables` 防火墙依赖内核 Netfilter 框架的钩子（特别是借助 `br_netfilter` 模块挂载在网桥转发路径上的 hook 点），而 Open vSwitch 走的是自己的内核转发模块 `openvswitch.ko`，数据包直接穿过 OVS 内部流表时根本不会触发 Linux 网桥的 `iptables` 钩子。

换句话说，直接在经典 OVS 网桥上写 `iptables` 规则是完全不生效的。为了给安全组提供一个能让 `iptables` 真正拦截到虚拟机报文的合法落脚点，Neutron 在早年的 `iptables_hybrid` 防火墙驱动里只能折中插入一块独立的 Linux 网桥 `qbr`——这个多出来的网桥压根不是为了优化转发，而是专门替安全组修建的一座「执法岗亭」。

到了较新的 OpenStack 发行版里（上游自 Mitaka/Newton 引入，随后在 Wallaby 及后续主流部署工具中逐步成为推荐默认项），社区打磨成熟了 `openvswitch` 原生防火墙驱动，终于拆掉了这座笨重的岗亭。

我把这两种防火墙驱动的数据面路径差异画成了下面这张对比图，你可以顺着箭头一眼看出 `qbr` 消失前后发生了什么。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    subgraph HYB["iptables_hybrid 驱动（经典方案）"]
        H_VM["虚拟机 vNIC"] --> H_TAP["tap 设备"]
        H_TAP --> H_QBR["Linux Bridge: qbr<br/>挂载 iptables 过滤链<br/>(neutron-openvswi-sg-chain)"]
        H_QBR -->|"veth pair: qvb / qvo"| H_BRINT["br-int<br/>(Open vSwitch)"]
    end

    subgraph OVSFW["openvswitch 防火墙驱动（现代方案）"]
        O_VM["虚拟机 vNIC"] --> O_TAP["tap 设备"]
        O_TAP -->|"直连取消 qbr 与 veth pair"| O_BRINT["br-int OpenFlow 流表<br/>ct(table=...,zone=local_vlan)<br/>直接调用内核 nf_conntrack"]
    end

    classDef vm fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef fw fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef br fill:#44475a,stroke:#8be9fd,color:#f8f8f2

    class H_VM,O_VM vm
    class H_QBR,O_BRINT fw
    class H_TAP,O_TAP,H_BRINT br
```

图 4 Neutron `iptables_hybrid` 防火墙驱动与原生 `openvswitch` 防火墙驱动的数据面路径对比

从上图中不难看出，`openvswitch` 防火墙驱动的核心突破在于 OVS 学会了通过 OpenFlow 的 `ct`（conntrack）动作直接调用 Linux 内核的 `nf_conntrack` 连接跟踪模块，并给每张本地 VLAN 分配独立的 `zone` 隔离域；从此 `tap` 可以直接插进 `br-int`，不仅链路缩短了、PPS 转发开销降低了，规则规模扩大时的下发效率也比逐个端口创建大批 `iptables` 链稳得多。

不过换代同样有代价：`iptables -S` 打印出来的是人类一眼就能读懂的线性白名单文本，而 OVS 防火墙驱动把有状态规则拆进了多张 OpenFlow 表与 `ct_state(+est-rel-rpl+trk)` 标志位里，排障的直观门槛确实抬高了一截。我们先看一眼原生 `openvswitch` 防火墙驱动在 `br-int` 上生成的两条核心 `conntrack` 流表长什么模样：

```bash
# openvswitch 防火墙驱动在 br-int 里直接调用内核 nf_conntrack（以 local_vlan=42 为 zone）
$ ovs-ofctl dump-flows br-int | grep -E "table=(71|72|73|81|82)" | head -n 5
 table=71, priority=65,ct_state=-trk,ip,reg5=0x14 actions=ct(table=72,zone=NXM_NX_REG6[0..15])
 table=72, priority=70,ct_state=+est-rel-rpl+trk,ip,reg5=0x14 actions=output:20
 table=72, priority=65,ct_state=+new-est+trk,ip,tcp,reg5=0x14,tp_dst=22 actions=ct(commit,zone=NXM_NX_REG6[0..15]),output:20
```

请你特别把目光停留在 `zone=NXM_NX_REG6[0..15]` 这个字段上，它解决了一个非常要命的多租户碰撞问题：宿主机上的 Linux 内核 `nf_conntrack` 表是全局唯一的一张大表，如果租户 A 和租户 B 同时使用了 `192.168.1.10` 访问 `192.168.1.20:80`，没有隔离域的话两条连接的五元组在内核表里就会撞车；OVS 防火墙驱动特意把每张租户网络在本机的 `local VLAN ID` 写入寄存器 `REG6` 当作 `conntrack zone`，从而让不同租户的重叠连接在内核跟踪表里互不干扰，只有先经过 `ct(table=72,...)` 查完跟踪状态之后，才会进入后面的 `table=72` 区分存量连接（`+est`）直接放行还是新建连接（`+new`）逐条匹配白名单。

再对照看一眼经典 `iptables_hybrid` 模式下真实的端口过滤链骨架，就能把两种实现的语义彻底对齐起来：

```bash
# iptables_hybrid 驱动下某个端口入向过滤链核心骨架
$ iptables -S neutron-openvswi-i7f3a1c2b-9
-A neutron-openvswi-i7f3a1c2b-9 -m state --state RELATED,ESTABLISHED -j RETURN
-A neutron-openvswi-i7f3a1c2b-9 -p tcp -s 10.0.0.0/8 -m tcp --dport 22 -j RETURN
-A neutron-openvswi-i7f3a1c2b-9 -m state --state INVALID -j DROP
-A neutron-openvswi-i7f3a1c2b-9 -j neutron-openvswi-sg-fallback

# 兜底链：凡是没有命中任何白名单的新建连接一律丢弃
$ iptables -S neutron-openvswi-sg-fallback
-A neutron-openvswi-sg-fallback -j DROP
```

读懂这五条规则，安全组在生产里一半以上的工单谜团就会当场解开。

先看最后一行 `sg-fallback -j DROP`：**安全组本质上是「纯白名单、无序匹配、有状态」的端口级访问控制模型。**它没有传统硬件防火墙那种「按优先级自上而下首条命中」的概念，也不存在显式的 `DENY` 拒绝规则——所有挂在同一个端口上的安全组规则会被展平合并成并列白名单，匹配任一一条即 `RETURN` 放行，一条都没命中就跌入兜底 `DROP`。因此，如果业务方提需求说「帮我放行 `0.0.0.0/0` 但唯独拉黑 `1.2.3.4`」，安全组模型本身是做不到的；要实现边界级有序拒绝规则，必须交给另一套定位完全不同的机制——FWaaS v2（Firewall as a Service，防火墙即服务）。

你可以用一个很形象的比喻来区分它们：安全组是装在每户居民家门口的防盗门门禁，由租户自己管理「谁能敲开我的 `22` 和 `443` 端口」；FWaaS 则是小区大门口的保安亭，作用于虚拟路由器端口边界，通常由管理员或网络策略团队按有序的允许/拒绝规则集管控进出整个子网的流量（顺带一提，早期颗粒度粗糙的 FWaaS v1 早已在 Rocky/Stein 周期弃用，生产中只应讨论基于策略组绑定路由器端口的 FWaaS v2）。

再回头看上面输出的第一行 `-m state --state RELATED,ESTABLISHED -j RETURN`，它就是有状态连接跟踪（`conntrack`）的直接体现，也恰恰是线上两个经典报障现象的总根源。

第一个现象是「收紧安全组之后好像没生效」。某工程师删掉了放行 `22` 端口的入向规则，结果原先已经连上的 SSH 会话居然还能继续敲命令，只有新开的终端才连不上；原因非常直白——**安全组的新增或删减规则只拦截匹配不到存量跟踪表的新建连接（`NEW`），已经处于 `ESTABLISHED` 状态的存量连接只要没被显式清理就会一直存活到内核超时。**

第二个更隐蔽的隐患则是节点全局 `conntrack` 表项耗尽。在开启 DVR 的计算节点上，除了每个端口的安全组状态之外，本节点本地 `qrouter` 与 `fip` 命名空间的 DNAT 会话同样消耗内核全局 `nf_conntrack` 表项（受 `net.netfilter.nf_conntrack_max` 参数限制）；一旦高并发短连接把表打满，新连接会被内核静默丢弃，从业务视角看现象与安全组拦截几乎一模一样，但规则里却找不到任何问题。日常运维中用下面两条命令就能迅速验明正身并按需清理存量跟踪会话：

```bash
# 查看当前连接跟踪表水位与上限
$ sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max
net.netfilter.nf_conntrack_count = 42815
net.netfilter.nf_conntrack_max = 262144

# 收紧高危端口安全组后，如需立刻切断某来源的存量连接
$ conntrack -D -p tcp --dport 22 -s 10.20.30.40
```

上面第一条命令读出了宿主机当前占用与系统天花板，当 `count` 持续逼近 `max` 的 `80%` 时就要立刻警惕内核 `nf_conntrack: table full, dropping packet` 告警；第二条命令则展示如何在紧急封禁时把残留的 `ESTABLISHED` 状态项从内核表中手动拔除，让收紧后的安全组瞬间对存量连接生效（关于内核 `conntrack` 桶大小、`zone` 隔离与异常状态码的底层深潜，你可以继续参考 [[云原生/云网络数据面与故障定位/04 安全组、conntrack、NAT 与连接异常|安全组、conntrack、NAT 与连接异常]]）。

安全组之外，端口上其实还藏着另一道更容易被新手忽略的底层闸门——Port Security（端口安全，即防欺骗 `anti-spoofing`）。

安全组管的是「谁能访问我」，端口安全管的则是「我能不能冒充别人的 MAC 或 IP 发包」。一旦某张虚拟机网卡内部跑起了容器网络（如 Calico/Flannel）、Keepalived 漂移虚 IP 或者透明负载均衡转发，它发出的报文源 IP 必然与 Neutron 分配给该端口的固定 IP 不一致，端口安全的底层流表就会毫不留情地将其静默丢弃，而且你在 `iptables` 里甚至看不到任何 `DROP` 计数增长。遇到这种「诡异丢包且无拒绝日志」的场景，记得第一时间怀疑防欺骗规则，正确的解法是按需通过 `allowed_address_pairs` 精确放行额外 IP/MAC 对，而非草率把整个端口的 `port_security_enabled` 关掉裸奔。

```bash
# 为运行 Keepalived VIP（10.0.1.250）的虚机端口放行额外地址对
$ openstack port set --allowed-address ip-address=10.0.1.250 web-port-01
```

这条命令只会把 `10.0.1.250` 补充进该端口的防欺骗白名单流表，既让漂移 VIP 的流量正常通过，又依然守住了阻止虚机伪造其他租户 IP 发包的安全底线。

讲完「通与不通」，这一节最后我们来补上「快与慢」的账本——QoS（Quality of Service，服务质量）与带宽管理。

自 Liberty 版本（2015 年）起，Neutron 引入了基于 `QoS Policy` 和 `QoS Rule` 的带宽治理框架，主要包含限速（`bandwidth_limit`）、DSCP 优先级标记（`dscp_marking`）以及结合 Placement 资源核算的最小保障带宽（`minimum_bandwidth`）。

不过在落地限速命令之前，有一个连不少资深工程师都会讲反的方向视角必须先给你校准：**在 Neutron 里，`--egress` 和 `--ingress` 是站在虚拟机自己的视角来命名的，而在宿主机 `tap` 端口与 Linux TC（Traffic Control）视角下，方向正好完全相反。**

- 虚拟机出向（`--egress`，即流量离开虚拟机、进入宿主机 OVS 端口）：从 OVS 端口视角看这是「入向」，因此 OVS Agent 会在 `tap`/`qvo` 口上配置 `ingress_policing_rate` 与 `ingress_policing_burst` 做管制（Policing）——超过令牌桶阈值的报文直接丢弃，依靠上层 TCP 拥塞退避压低速率，对 UDP 则表现为硬丢包。
- 虚拟机入向（`--ingress`，即外部流量离开宿主机 OVS 端口、灌进虚拟机）：从宿主机 `tap` 口视角看这是「出向」，因此 Neutron（自 Queens/Rocky 引入 TC 封装后）可以在 `tap` 出口挂载 Linux TC 的 HTB（Hierarchical Token Bucket，分层令牌桶）队列做整形（Shaping）——超额报文先在队列里短暂排队平滑发出去，尽可能减少突发性丢包。

下面是一组真实的 Neutron QoS 策略创建命令，给某张业务端口同时加上出向限速与 DSCP 标记：

```bash
$ openstack network qos policy create policy-web
$ openstack network qos rule create --type bandwidth-limit \
  --max-kbps 512000 --max-burst-kbits 51200 --egress policy-web
$ openstack network qos rule create --type dscp-marking \
  --dscp-mark 46 policy-web
$ openstack port set --qos-policy policy-web web-port-01

# 在宿主机上核验出向限速（对应 OVS 端口入向 policing）是否真正下发
$ ovs-vsctl list interface tap7f3a1c2b-90 | grep -E "ingress_policing"
ingress_policing_burst: 51200
ingress_policing_rate: 512000
```

上面最后这条 `ovs-vsctl list interface` 命令直接印证了刚才的方向反转：我们明明在 Neutron API 里配置的是 `--egress`（虚机出向），而在宿主机 `tap` 接口属性里看到的却是 `ingress_policing_rate: 512000` 和 `ingress_policing_burst: 51200`。如果是反向配置了 `--ingress`（虚机入向），那在宿主机上就应该用 `tc qdisc show dev tap7f3a1c2b-90` 和 `tc class show` 去核对 Linux HTB 队列整形是否挂载成功。

顺带提一句最小保障带宽（`minimum_bandwidth`）：传统限速管的是「最多给你多少」，而 NFV 或实时音视频业务更关心「至少能保证我多少」；从 Stein 版本开始，Neutron 会配合 Nova 的 Placement 服务，把计算节点物理网卡的可保障带宽（配置项 `resource_provider_bandwidths`）提前登记为库存资源，调度阶段就先扣减额度、防止把两个各自承诺 `10 Gbps` 的虚机同时塞进一张 `10 Gbps` 物理网卡里，再用底层队列去兑现承诺。没有 Placement 调度核算做前提的最小带宽策略，本质上只是一张无法兑现的空头支票。

需要明确的是，上面 `dscp-mark 46`（即 EF，加速转发）本质上只是往 IP 头里贴了一张优先级标签，它不像限速那样由宿主机自己强制执法，如果上游接入交换机配置了「不信任入向 DSCP」或者没有针对 EF 配置高优先级调度队列，这个标签离开计算节点后就没有任何效果（相反，如果交换机盲目信任租户自己改写的 DSCP，恶意虚拟机反而能伪造高优先级插队，所以物理网边界的信任策略必须与虚拟层对齐）。另外，把 QoS 策略绑在 Network 上时只对新建或后续重绑的端口生效，还是绑在具体 Port 上立即生效，也是批量变更限速时常踩的认知误区。

## 分层排查路径与 OVN 演进：把复杂性搬到看得见的地方

把前面三章的底层机制全部贯通之后，我们就该把这些知识变成线上值班室里能直接上手的排查手册了。

面对最常见的「跨主机实例不通，但同主机实例互通正常」这张工单，我们其实已经拿到了一条非常珍贵的排除线索：既然同主机互通正常，就已经证明了虚拟机网卡、`tap`、`br-int`、安全组和端口安全这条本地链路大概率健康，我们可以直接把排查枪口对准隧道层与三层路由，顺着下面这张决策流逐跳收网。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S["报障：跨主机不通<br/>(同主机互通正常)"] --> C1{"两端 br-tun 的<br/>VNI 是否一致？"}
    C1 -->|"否"| F1["查 ml2_conf vni_ranges<br/>与数据库网段映射漂移"]
    C1 -->|"是"| C2{"小包通、大包断？<br/>(ping -M do -s 1422)"}
    C2 -->|"是"| F2["MTU 开销未扣减 50 字节<br/>查物理 MTU 与 DHCP 下发值"]
    C2 -->|"否"| C3{"两节点间 UDP 4789<br/>是否单播可达？"}
    C3 -->|"否"| F3["查物理防火墙 UDP 放行<br/>与头端复制对端 VTEP 列表"]
    C3 -->|"是"| C4{"涉及浮动 IP 或跨子网？"}
    C4 -->|"是 (DVR)"| F4["登实例所在计算节点查<br/>qrouter / fip 与 ip rule<br/>(无浮动 IP 出网查网络节点 snat)"]
    C4 -->|"否 (纯二层)"| F5["dump-flows br-tun 查 table 20/21/22<br/>及 conntrack -C 水位"]

    classDef start fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef dec fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef fix fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class S start
    class C1,C2,C3,C4 dec
    class F1,F2,F3,F4,F5 fix
```

图 5 跨主机实例不通与 DVR 浮动 IP 异常的分层排查决策路径

如上图所示，顺着这张决策树往下查，每一刀都切在最关键的故障分水岭上：对比两端 `ovs-ofctl dump-flows br-tun` 里的 `NXM_NX_TUN_ID` 能立刻抓出 VNI 号段错配；用 `ping -M do -s 1422` 加上物理网卡抓包能立刻定性是不是 `50` 字节 MTU 黑洞；用 `tcpdump -i <underlay-if> udp port 4789` 能直接看出对端物理防火墙有没有把 UDP 隧道报文吞掉（不少团队放行了 SSH 和控制面 TCP 端口却漏掉了 UDP `4789`）。

特别需要扭转的是切换到 DVR 之后的一条排障肌肉记忆：在集中式路由时代，遇到任何浮动 IP 不通大家本能就往网络节点跑；而在 DVR 时代，正确顺序是**先问清楚这股流量的方向和归属**——有浮动 IP 的南北向 DNAT 故障，直接登实例所在的计算节点查 `qrouter-*`、`fip-*` 和 `ip rule`；没有浮动 IP 的虚拟机主动出网 SNAT 故障，才需要回到网络节点查 `snat-*` 命名空间。

```bash
# DVR 计算节点上排查浮动 IP DNAT/SNAT 映射与策略路由的最小取证组合
$ openstack floating ip show 203.0.113.25 -c port_id -c router_id -c fixed_ip_address -c status
$ ip netns exec qrouter-3c9f01b2-88aa-4e11-b2c3-aabbccddeeff iptables -t nat -S | grep 203.0.113.25
$ ip netns exec qrouter-3c9f01b2-88aa-4e11-b2c3-aabbccddeeff ip route show table 16
```

这三条命令按「API 控制面归属 -> 命名空间 NAT 规则 -> 策略路由出口」顺序收拢证据：第一步核对外部网关和端口绑定是否依然存在，第二步确认本地 `qrouter` 的 DNAT/SNAT 规则确实已经下发且指向正确的内网固定 IP，第三步确认回包能顺着 `table 16` 准确交进本地 `fip-*` 命名空间发往 `br-ex`；最后再回虚拟机里核对 `ip route` 默认网关以及安全组放行与 `conntrack` 状态，绝大多数浮动 IP 工单在五分钟内就能锁死根因。

日常巡检中，除了基础的 `openstack network agent list`，我还建议把几项经典的「慢性病」指标自动化采集起来：一是 `vni_ranges` 的号段已用占比，防止业务扩容时新网络突然创建失败；二是各计算节点 `conntrack -C` 与 `nf_conntrack_max` 的比值，防备短连接打爆跟踪表；三是安全组展平后的单节点总规则数与 OVS 流表规模，防止某个租户滥配几百条宽泛白名单拖垮整台宿主机的 Agent 下发延迟；四是 `br-tun` 里隧道端口对端数量是否与集群活跃节点数一致（对端缺失往往比 Agent 心跳超时更早暴露同步异常）。

不过，讲到这里你心里多半会冒出一个更大的架构追问：既然经典 Neutron 要同时维护 L2 Agent、L3 Agent、DHCP Agent、Metadata Agent、RabbitMQ 心跳同步、`l2population` 补丁式 ARP 优化，还要忍受 SNAT 集中单点和 `iptables`/流表两套包袱，社区难道没有从根上重新设计一套更干净的架构吗？

答案当然是有的，那就是 OVN（Open Virtual Network，开放虚拟网络）。OVN 最早脱胎于 Open vSwitch 社区（2016 年独立演进），到 OpenStack Rocky 版本达到生产可用，自 Victoria（2020 年）起甚至已经成为 DevStack 的默认网络后端。

OVN 做出的架构革命非常彻底：它直接把逻辑交换机、逻辑路由器、ACL 安全组规则全部收拢进两级高可用数据库——NB（Northbound，北向，描述租户意图）和 SB（Southbound，南向，描述展开后的逻辑流表与物理节点绑定）；而在每一台计算与网关节点上，不再有零散的 L2/L3/DHCP Agent 各自通过 RabbitMQ 最终一致，取而代之的只有一个统一的 `ovn-controller` 进程，直接监听 SB 数据库并把逻辑流表精准翻译为本地 `br-int` 的 OpenFlow 流表（更深层的 `NB/SB` 数据流和 `ovn-trace` 排障实战详见 [[云原生/云网络数据面与故障定位/07 OVN——NB-SB 数据库、逻辑流到实际转发|OVN 架构与转发]]）。

我把经典 Neutron（ML2/OVS + DVR + `l2population`）与 OVN 的核心架构差异收拢在了下面这张对比表里。

| 维度 | Neutron 经典布局（ML2/OVS + DVR） | ML2/OVN 现代架构 |
| :--- | :--- | :--- |
| 节点常驻组件 | L2/L3/DHCP/Metadata 多个独立 Agent | 单一 `ovn-controller`（加轻量 Metadata 代理） |
| 状态同步载体 | RabbitMQ 消息队列（最终一致，易积压陈旧） | OVN Southbound 数据库（Raft 集群一致视图） |
| 路由与 SNAT 分布 | 东西向与浮动 IP 分布，SNAT 默认集中 | 全分布式路由，含 BFD 保护的分布式网关 SNAT |
| 泛洪与 ARP 治理 | 依赖 `l2population` 补丁式推送表项 | 逻辑拓扑内建 ARP 代答与定向转发 |
| 默认隧道协议 | VXLAN（UDP `4789`） | Geneve（UDP `6081`，TLV 携带安全组等元数据） |
| 安全组语义模型 | 纯白名单、无序匹配 | 有序逻辑 ACL（支持显式优先级与拒绝动作） |
| 核心排障工具链 | `ovs-ofctl` / `ip netns` / `iptables` / `conntrack` | `ovn-nbctl` / `ovn-sbctl` / `ovn-trace` / `ovs-ofctl` |

不难看出，OVN 正是在经典 Neutron 踩完十年坑之后交出的一份重构答卷：它借用 Geneve 的可变长 TLV 选项区把逻辑源端口与安全组上下文直接塞进了隧道包头，顺手消灭了 `l2population` 这个补丁和分散的 Agent 群体。

不过，这依然不意味着所有存量集群明天就该连夜切换 OVN。OVN 带来的迁移代价同样真实：整个团队过去沉淀的 `ip netns` 与 `iptables` 排障直觉几乎要推倒重建，转向全新的 `ovn-sbctl` 与 `ovn-trace` 工具链；安全组变成有序 ACL 之后，边界语义和存量策略翻译也要逐条审计；更不用说底层 OVN DB 的 Raft 选主与规模性能同样需要新的监控经验。

**复杂度从来不会凭空消失，它只会被搬到另一个更可控的层次。**对于从零搭建的新集群，我建议直接认真评估 ML2/OVN；而对于运转平稳、尚未撞上 L2/L3 Agent 规模墙或集中式 SNAT 瓶颈的存量 ML2/OVS + DVR 环境，先把本文的 VXLAN MTU 核算、`l2population` 巡检与 `conntrack` 水位治理做扎实，往往比贸然发起一次伤筋动骨的架构切换要稳妥得多。

如果你希望继续沿着单个数据包的字节级视角把 VXLAN/Geneve 抓包拆解到底，可以配合 [[云原生/云网络数据面与故障定位/03 Overlay 网络——VXLAN-Geneve、MTU 与分片|Overlay 网络]] 一起阅读。

## 总结

在今天这篇文章中，我为你详细讲解了 OpenStack Neutron 迈向大规模多租户网络时必须攻克的三座核心关卡：VXLAN 叠加网络、DVR 分布式虚拟路由，以及安全组与 QoS 的数据面执法机制。

回顾整条推演主线，我们先从 VLAN 的 `4094` 上限和物理交换机逐跳联动困境出发，算清了 VXLAN `50` 字节固定封装开销（及外层 VLAN 加 `4` 字节、IPv6 加 `20` 字节的边界增量）、UDP 源端口 ECMP 哈希以及 MTU `1450` 调优的精确账本；接着钻进计算节点的 `br-tun` 网桥，看懂了 `in_key=flow` 流表隧道端口、`table=0` 到 `table=22` 的双向翻译流水线，以及 `l2population` 如何用控制面先验知识消灭绝大多数无谓的 ARP 泛洪。

随后，我们对照集中式 `qrouter` 的绕行与单点瓶颈，还原了 DVR 在计算节点部署 `qrouter-*` 与 `fip-*` 却刻意在网络节点保留 `snat-*` 的克制设计；最后沿着包路径剖析了 `iptables_hybrid` 与原生 `openvswitch` 防火墙驱动的换代、`conntrack zone` 防重叠隔离与跟踪表陷阱、端口安全防欺骗、TC/OVS 视角下的 QoS 限速方向反转与 Placement 最小带宽核算，并以排查决策树和 OVN 架构对照收束全文。

如果把今天的内容浓缩成一句话，那就是：VXLAN 把隔离复杂性搬给了 MTU 与控制面表项，DVR 把路由瓶颈搬给了多副本运维与 `conntrack` 水位，而 OVN 则进一步把多 Agent 协同收拢进了一致的逻辑数据库里。在下一篇文章中，我们将离开网络维度，转去探讨虚拟机的数据如何才能活得比虚拟机实例更久——也就是 [[云原生/OpenStack/08 Cinder 块存储——卷生命周期与 Ceph RBD 后端|08 Cinder 块存储]] 与 Ceph RBD 后端的完整实现。

## 参考资料

1. IETF RFC 7348, *Virtual eXtensible Local Area Network (VXLAN)* (August 2014): https://datatracker.ietf.org/doc/rfc7348/
2. IETF RFC 8926, *Geneve: Generic Network Virtualization Encapsulation* (May 2020): https://datatracker.ietf.org/doc/rfc8926/
3. OpenStack Documentation, *Neutron Networking Guide — Distributed Virtual Routing (DVR)*: https://docs.openstack.org/neutron/latest/admin/deploy-ovs-ha-vrrp.html
4. OpenStack Documentation, *Neutron QoS Configuration and ML2/OVS Firewall Driver*: https://docs.openstack.org/neutron/latest/admin/config-qos.html
5. OpenStack Documentation, *ML2/OVN Integration Architecture*: https://docs.openstack.org/neutron/latest/ovn/
6. Open vSwitch Documentation, *Conntrack Integration & Design*: https://docs.openvswitch.org/en/latest/faq/design/
7. 站内关联专栏：[[云原生/OpenStack/06 Neutron 架构——ML2、OVS 与网络命名空间|06 Neutron 架构]] · [[云原生/云网络数据面与故障定位/03 Overlay 网络——VXLAN-Geneve、MTU 与分片|Overlay 网络与 MTU]] · [[云原生/云网络数据面与故障定位/04 安全组、conntrack、NAT 与连接异常|安全组与 conntrack]] · [[云原生/云网络数据面与故障定位/07 OVN——NB-SB 数据库、逻辑流到实际转发|OVN 架构与转发]]
