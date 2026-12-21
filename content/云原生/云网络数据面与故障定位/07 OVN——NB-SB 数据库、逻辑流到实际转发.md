---
title: "07 OVN——NB-SB 数据库、逻辑流到实际转发"
date: 2026-12-16
tags: [云原生, 网络, 故障排查, OpenStack, 分布式系统]
keywords: [OVN, OVN_Northbound, OVN_Southbound, ovn-northd, ovn-controller, Logical_Flow, ovn-trace, Geneve, nb_cfg, hv_cfg]
aliases: [OVN原理与排障, OVN逻辑流到实际转发, OVN排障指南]
---

# 07 OVN——NB-SB 数据库、逻辑流到实际转发

**摘要：**

当云平台网络后端从传统 ML2/OVS 演进到 OVN（Open Virtual Network）之后，许多熟悉抓包与流表的老手会撞上同一堵墙：登录宿主机敲下 `ovs-ofctl dump-flows br-int`，迎面扑来的不再是直观的端口转发规则，而是几十张编号表、大量 `reg0`–`reg15` 寄存器加载和令人眼花缭乱的 `conjunction()` 表达式。本文彻底拆解 OVN「声明式逻辑网络 + 集中式编译 + 分布式落地」的三层控制面架构，讲透传统代理为何在千节点规模下撞上消息风暴与单点路由瓶颈，以及单 `br-int` 架构如何去掉多余的 `qbr` 与 `br-tun` 跳数；随后剖析 `OVN_Northbound`、`ovn-northd`、`OVN_Southbound` 与 `ovn-controller` 如何借由 OVSDB 原子事务、Raft 集群与 Relay 扇出、探测心跳调优、`Datapath_Binding`、`Port_Binding` 类型体系、`Logical_Flow`、`Load_Balancer` 原生转发、`NAT` 状态分流以及 `nb_cfg`/`sb_cfg`/`hv_cfg` 单调序号把意图一步步编译成 OpenFlow 物理流、独立 `ct_zone` 和 Geneve 隧道 TLV 元数据。文章最后给出 `ovn-trace` 与 `ovs-appctl ofproto/trace` 联动的四层排查流程与五步只读速查法，结合 `conjunction()` 展开、`chassisredirect` 与东西向分布式路由、`MAC_Binding` 老化、ACL 丢包日志、`coverage/show` 与增量处理引擎（I-P）统计，通过单宿主失联、控制面堆积、VIP 后端异常和物理封装阻断等多类场景区分「还没生效」与「不会生效」，并明确直改流表禁忌、OVSDB Raft 备份边界、跨平台命名回溯习惯与从传统 OVS 迁向 OVN 的能力迁移清单。

## 为什么 OVS 流表突然看不懂了：从逐台下发到声明式编译

今天我和你分享的主题是：OVN 的核心架构与编译管线，以及在这种声明式虚拟网络后端里，我们该如何穿透 `OVN_Northbound`、`OVN_Southbound`、逻辑流与 OpenFlow 物理流，精准定位每一次转发断点。

在前面六篇文章中，我们始终站在一套经典模型上建立认知：不管是 OpenStack 的 ML2/OVS 还是早期容器网桥方案，网络控制面通常都是「逐台下发」——中心服务算出每台宿主机大概要什么规则，再经由消息队列或本地 agent 转成相对直观的 `br-int` 与 `br-tun` 流表。

所以你在第 06 篇里还能顺手对着 `br-tun table=20` 一眼读出哪台虚机 MAC 映射到了哪条 VXLAN 隧道 `tun_id`。

可是，当集群规模膨胀到数千台宿主机、上万条安全组规则以及高频弹性扩缩容时，这套「逐台 agent + 消息队列广播」的老架构就开始处处吃紧：一次安全组批量变更就能借着 `O(N)` 扇出掀翻 RabbitMQ，分布式路由、东西向 NAT 与跨节点 DHCP 往往还要仰仗集中式 Network 节点充当带宽和故障单点，而不同节点上异步到达的 RPC 消息更会撕出陈旧的幽灵流表。

OVN 正是为了根治这些痛点而被 Open vSwitch 社区孵化出来的原生控制面——它干脆抛弃了消息队列逐台通知的做法，转而用事务型数据库 OVSDB 承载全集群声明状态，由服务端按表变化精准推送增量通知。同时，它在宿主机数据面也做了一次大刀阔斧的瘦身：虚机的 `tap` 网卡直接插进唯一的核心集成桥 `br-int`，不再需要为了挂安全组而额外桥接一层 `qbr` 和一对 `qvb`/`qvo` 虚拟网卡，也不再需要单独的 `br-tun` 桥做 VLAN 到隧道键的二次跳转。少了这两层多余跳转后，不仅内核态转发路径变短、也彻底避开了 `bridge-nf-call-iptables` 开关被误关导致的规则失效风险，安全组全部由 `br-int` 里基于 OVS 原生 `ct()` 动作的有状态流表承担。不过，当你第一次在一台 OVN 宿主机上敲下 `ovs-ofctl dump-flows br-int`，迎面看到的画风往往会让人倒吸一口凉气。

```bash
# 传统 ML2/OVS 下相对直观的转发表项
 table=20, priority=2,dl_vlan=1,dl_dst=fa:16:3e:00:00:0c actions=load:0->NXM_OF_VLAN_TCI[],load:0x64->NXM_NX_TUN_ID[],output:"vxlan-c0a8640c"

# OVN 宿主机 br-int 里编译生成的典型 OpenFlow 物理流
 cookie=0xa7c3e910, table=35, priority=50,metadata=0x1,dl_dst=fa:16:3e:00:00:0c actions=load:0x2->NXM_NX_REG15[],resubmit(,40)
 cookie=0xb2104f88, table=16, priority=2002,ip,reg15=0x2,nw_src=10.10.0.11 actions=conjunction(12,1/2)
 cookie=0xb2104f88, table=16, priority=2002,tcp,reg15=0x2,tp_dst=443 actions=conjunction(12,2/2)
```

把上下两段流表摆在一起，你马上就能理解为什么老手刚迁过来时会直呼「看不懂了」：没有了熟悉的 `dl_vlan=1`，取而代之的是 `metadata=0x1`、`reg15=0x2`、`conjunction(12,1/2)` 和一大串看不出业务语义的 `resubmit()`。

**OVN 不是 OVS 的升级版，它用「声明式逻辑网络 + 集中式编译 + 分布式落地」重写了整个网络控制面，因此排障入口也必须从「直读交换机流表」升级为「逻辑层 → 编译层 → 物理层」三层贯通。**

为了让你在脑子里瞬间立住这套分工，我们可以借用「建筑设计与施工」打个比方。

你在云平台里建了一张子网、配了一条安全组，写入 `OVN_Northbound` 数据库的其实就是「设计图纸」——它只描述『我要两台逻辑机器在逻辑上互通、允许 443 端口』，压根不提哪台物理机。

接着 `ovn-northd` 把这份图纸编译成与物理机解耦的 `Logical_Flow`（施工标准详图）并落进 `OVN_Southbound` 数据库。

最后驻扎在每台宿主机上的 `ovn-controller` 像本地施工队一样，结合自己手里真正挂着的虚机端口，把施工标准详图翻译成本地 `ovs-vswitchd` 能跑的 OpenFlow 物理流并写入 `br-int`。

这个比喻最值钱的地方在于解释了为什么「图纸画对了」不等于「房子盖好了」；但它的边界同样不能搞混——现实里的施工队盖完墙就撤场了，而 OVN 里的 `ovn-northd` 与 `ovn-controller` 是永不停歇的持续协调循环（Reconciliation Loop）。

这就意味着，如果你像过去习惯的那样偷偷在宿主机上手动改了一堵墙（敲 `ovs-ofctl add-flow` 或 `del-flows`），用不了多久，施工队就会对照着南向施工图把它强行抹平重砌。

下面这张全景架构图把 OVN 的两座数据库、两级守护进程以及每台宿主机的数据面清晰串成了一条端到端链路，也一并标出了共享故障域与局部故障域的物理边界。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    CMS["上层云管 CMS<br/>Neutron / OVN-Kubernetes"] -->|"声明逻辑拓扑与 ACL"| NB[("OVN_Northbound DB<br/>Logical_Switch / Router / ACL")]
    subgraph SHARED["共享控制面故障域（多机同时受影响）"]
        NB <-->|"OVSDB 监听与写回"| NORTHD["ovn-northd<br/>编译引擎"]
        NORTHD <-->|"生成逻辑流与读取绑定"| SB[("OVN_Southbound DB<br/>Logical_Flow / Port_Binding / Chassis")]
    end
    SB <-->|"JSON-RPC / Raft / Relay"| CTRL1["compute-01<br/>ovn-controller"]
    SB <-->|"JSON-RPC / Raft / Relay"| CTRL2["compute-02<br/>ovn-controller"]
    subgraph LOCAL1["局部故障域（单机受影响）"]
        CTRL1 -->|"OpenFlow 下发"| OVS1["ovs-vswitchd<br/>br-int / genev_sys_6081"]
        OVS1 --> DP1["内核 datapath / conntrack"]
    end
    subgraph LOCAL2["局部故障域（单机受影响）"]
        CTRL2 -->|"OpenFlow 下发"| OVS2["ovs-vswitchd<br/>br-int / genev_sys_6081"]
        OVS2 --> DP2["内核 datapath / conntrack"]
    end
    DP1 <-->|"Geneve UDP 6081（含 TLV 元数据）"| DP2

    classDef cms fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef db fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef ctrl fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef dp fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class CMS cms
    class NB,SB db
    class NORTHD,CTRL1,CTRL2 ctrl
    class OVS1,OVS2,DP1,DP2 dp
```

图 1 OVN 两座 OVSDB 数据库、两级控制器与共享/局部故障域全景架构

如上图所示，整条控制链路里只有「逻辑层意图 → 编译层逻辑流 → 物理层 OpenFlow」都严丝合缝地对齐时，跨机流量才会真正通畅。

还需要明确一个在宿主机进程视角里极容易被混淆的边界：每台计算节点上其实同时跑着两套各司其职的组件——一套是负责本地数据库配置与高速转发的 `ovsdb-server`（本地 `conf.db`）加 `ovs-vswitchd` 加内核 `datapath`，另一套则是远程连向中心 SB DB、经由本地 Unix Socket 以 OpenFlow 协议向 `br-int` 下发流表的 `ovn-controller`。平时正常转发的数据包根本不经过 `ovn-controller` 进程；只有少数诸如本地代答 DHCP、动态 ARP 学习或控制器日志采样这类慢路径动作，才会触发 OpenFlow `packet-in` 上送到 `ovn-controller` 处理。

同时你还能一眼看出一条无比省力的影响面判据：一旦某次变更之后多台宿主机同时不生效，火力应该直扑顶层的 `OVN_Northbound`、`ovn-northd` 与 `OVN_Southbound` 共享控制面；而如果只有某一台宿主机上的虚机异常，那问题多半就藏在这台机器自己的 `ovn-controller`、`ovs-vswitchd` 或本地内核数据面里。此外还要记住一条根本事实：**两座数据库里存的永远只是「期望状态（Desired State）」，而不是数据面此刻的「实际状态（Actual State）」。** 数据库自己只负责存表和分发事件，不会替你校验一条 ACL 规则是否合理，也不会主动发现某个物理端口的网卡掉电了；所以当你在排查时说出「数据库里明明都写对了」，这句话只排除了上层 CMS 漏下发意图这一种可能，绝不能当作网络已经恢复的证据。

## 两座数据库与两级守护进程：OVN_Northbound、OVN_Southbound 与 ovn-northd 的协作机制

顺着刚才的全景图往下剥，想要在 OVN 世界里不迷路，你必须先认清 `OVN_Northbound`（以下简称 NB DB）和 `OVN_Southbound`（以下简称 SB DB）里最重要的几张核心表，以及它们之间靠什么主键勾连在一起。

NB DB 是直接面对 OpenStack Neutron 或 OVN-Kubernetes 这类云管平台（CMS，Cloud Management System）的唯一入口，它使用的全是与物理位置无关的纯逻辑概念：`Logical_Switch`（逻辑二层交换机，常对应一张子网）、`Logical_Switch_Port`（虚机或 Pod 对应的逻辑口）、`Logical_Router` 与 `Logical_Router_Port`（逻辑三层路由器及其端口）、`ACL`（访问控制规则）、`NAT`、`Load_Balancer`、`DHCP_Options`，以及用来给规则批量分组的 `Address_Set` 与 `Port_Group`。

你会发现，遍翻整座 NB DB，根本找不到任何物理宿主机名、宿主 IP 或隧道口名称。

而 `ovn-northd` 读到这些表之后，就会把它们编译并灌进承上启下的 SB DB。

SB DB 里最核心的表可以按职责分为两组：第一组是描述逻辑网络编译结果的 `Datapath_Binding`（每个逻辑交换机或逻辑路由器在这里拿到一个全局唯一的整数 `tunnel_key`）和 `Logical_Flow`（与物理位置无关的抽象匹配动作流水线）；第二组则是物理世界主动「上报注册」的 `Chassis`（每台接入网络的宿主机节点）、`Encap`（该节点对外暴露的 Geneve/VXLAN 隧道 IP 与封装类型），以及整套体系里最关键的桥梁表 `Port_Binding`——正是 `Port_Binding` 把一个逻辑端口（`logical_port`）、它所属的逻辑网段（`datapath`）、它独有的 `tunnel_key`，以及它当下真正落户的物理宿主机（`chassis`）缝合在了一起。

顺带掌握 `Port_Binding.type` 字段的几种常见取值，你在查南北向和跨网段路由时会省掉一半弯路：普通虚机或 Pod 端口的 `type` 为空字符串 `""`；连接逻辑交换机和逻辑路由器的内部虚拟口是 `patch`；负责连接物理外部网络（对应宿主上的 `br-ex` 与 `ovn-bridge-mappings`）的是 `localnet`；专为本地 `ovn-metadata-agent` 这类每机常驻代理准备、不随虚机迁移且不跨隧道传播的是 `localport`；而承担集群南北向集中 SNAT 与浮IP 出口的分布式路由器网关口，则是 `chassisredirect`（它绑定在优先级最高的那台网关 Chassis 上，并通常靠 BFD 探测在网关宕机时实现亚秒级自动切换）。另外在 OVSDB 模型里还存在「根表」与「非根表自动回收」之分：像 `ACL` 属于被 `Logical_Switch` 或 `Port_Group` 引用的非根表，一旦从上层解除引用就会被数据库垃圾回收机制自动清除，写排障脚本时切忌把 `ACL` UUID 当作永久静态主键缓存。

理论讲到这里，我们直接敲两条最常用的只读查询命令，看看一座真实运行的 OVN 集群在 NB 和 SB 里到底长什么样（以下输出为隔离实验环境的精简样本）。

```bash
# 1. 在 NB DB 查看纯逻辑拓扑（不含任何宿主机信息）
$ ovn-nbctl show
switch 8f2c1a0e-1111-4000-8000-000000000001 (ls-app)
    port vm-a-port
        addresses: ["fa:16:3e:00:00:0a 10.10.0.11"]
    port vm-c-port
        addresses: ["fa:16:3e:00:00:0c 10.10.0.21"]
    port ls-app-to-lr
        type: router
        router-port: lr-to-ls-app
router 3a7b4d2c-2222-4000-8000-000000000002 (lr-core)
    port lr-to-ls-app
        mac: "fa:16:3e:ff:00:01"
        networks: ["10.10.0.1/24"]

# 2. 在 SB DB 查看物理 Chassis 注册与 Port_Binding 落点
$ ovn-sbctl show
Chassis compute-01
    hostname: compute-01
    Encap geneve
        ip: "192.168.100.11"
        options: {csum="true"}
    Port_Binding vm-a-port
Chassis compute-02
    hostname: compute-02
    Encap geneve
        ip: "192.168.100.12"
        options: {csum="true"}
    Port_Binding vm-c-port
```

把上下两段输出放在一起对照，整个 OVN 的逻辑-物理映射瞬间就透明了：在 `ovn-nbctl show` 里，`vm-a-port` 和 `vm-c-port` 只是挂在逻辑交换机 `ls-app` 下的两条记录，你根本不知道它们在哪台机器上；而一转头看 `ovn-sbctl show`，就能立刻确认 `vm-a-port` 被绑定到了隧道 IP 为 `192.168.100.11` 的 `compute-01`，`vm-c-port` 被绑定到了 `192.168.100.12` 的 `compute-02`，两者使用的封装协议是开启了外层校验和的 `geneve`。

如果哪天你在 NB 里明明创建了端口，可 `ovn-sbctl show` 的任何一台 `Chassis` 下面都找不到这条 `Port_Binding`，那问题九成出在宿主机侧 `ovs-vsctl` 没写好 `external_ids:iface-id`（导致本地 `ovn-controller` 不认领这个网卡）。此外，你还可以用 `ovn-sbctl find Port_Binding up=false` 一把捞出集群里「已经认领却还没就绪」的异常端口，快速定位刚拉起但流表未装完或网卡未上报状态的实例。更进一步，现代 OVN 还在宿主机本地 `Interface` 表里写入了一个极实用的回执字段 `external_ids:ovn-installed`：你可以直接运行下面两条命令确认这个虚机网卡不仅已经认领，而且对应的 OpenFlow 规则也确实落进了本地 `br-int`。

```bash
$ ovs-vsctl get Interface tap-a external_ids:iface-id
"vm-a-port"
$ ovs-vsctl get Interface tap-a external_ids:ovn-installed
"true"
```

在容器网络（比如 OVN-Kubernetes）或虚拟机热启动场景里，CNI 插件和 Nova 正是靠盯着 `ovn-installed="true"` 这颗绿灯，才放心通知业务进程「网络已经就绪，可以开始发包了」。这里顺便提一句 `ovn-nbctl` 与 `ovn-sbctl` 的事务特性和版本纪律：在单条 `ovn-nbctl` 命令里用 `--` 串联多条变更（例如建端口并同时绑到端口组），整组动作会被封装进同一笔 OVSDB JSON-RPC 事务里原子提交，彻底杜绝「端口建了一半、安全组没挂上」的半成品窗口；同时在滚动升级集群时，务必留意 `external_ids:ovn-match-northd-version` 参数——当 `ovn-controller` 与中心 `ovn-northd` 的内部版本号不一致且开启了该校验时，`ovn-controller` 会主动拒绝编译未知的新版本逻辑流动作并暂停更新本地流表，直到升级对齐为止，这虽然保护了数据面不被误编译搞崩，但如果你升级顺序颠倒（先升了中心 `ovn-northd` 忘了升计算节点），就会让整批节点卡在旧 `hv_cfg` 上动弹不得。

接下来看两座数据库的高可用底层：`OVSDB` 集群模式（Raft）。

在生产集群里，NB DB 和 SB DB 通常各自运行为一个 3 节点 Raft 集群，而 `ovn-northd` 以多副本抢占 OVSDB 锁（active-standby）的方式运行。

当你怀疑整个集群控制面变慢或出现选主抖动时，可以直接查询 Raft 状态，并在必要时对只读查询加上 `--no-leader-only` 以免压垮 Leader。

```bash
$ ovs-appctl -t /var/run/ovn/ovnsb_db.ctl cluster/status OVN_Southbound
9d12
Name: OVN_Southbound
Cluster ID: a41f (a41f9c2e-...)
Server ID: 9d12 (9d127b10-...)
Address: ssl:192.168.100.51:6642
Status: cluster member
Role: leader
Term: 7
Leader: self
Vote: self
Election timer: 10000
Log: [2418, 2499]
Entries not yet committed: 0
Entries not yet applied: 0
Connections: ->3c04 ->7f81 <-3c04 <-7f81
Servers:
    9d12 (9d12 at ssl:192.168.100.51:6642) (self)
    3c04 (3c04 at ssl:192.168.100.52:6642)
    7f81 (7f81 at ssl:192.168.100.53:6642)
```

上面输出里最值得盯紧的三项是 `Role`、`Term` 和 `Entries not yet applied`：如果 `Term` 在几分钟内疯狂往上跳，说明节点间网络延迟或磁盘 fsync 抖动正在引发频繁选举，往往会导致整个集群的 `ovn-northd` 与 `ovn-controller` 跟着集体断连重同步。在繁忙的生产集群里，默认 `1000 ms` 的 Raft `Election timer` 很容易被一次数据库日志压缩（compaction）或大事务写盘卡顿误触发，因此很多线上部署会将其稳妥调高到 `10000 ms`，并周期关注 Raft 文件体积与快照间隔（异常膨胀时可核查 `ovs-appctl -t /var/run/ovn/ovnsb_db.ctl ovsdb-server/compact` 触发时机与是否存在客户端频繁重写大字段）。

顺带提一句规模边界：当集群超过一千台宿主机时，所有 `ovn-controller` 同时直连 3 节点 SB Raft 集群会带来沉重的 JSON-RPC 扇出与全量重连风暴。因此超大规模部署通常会在 `ovn-controller` 和 SB Raft 之间架设一层无状态的 OVSDB Relay（中继节点），把读连接扇出压力卸载到 Relay 池上，同时让真正的 Raft 成员安心处理 `ovn-northd` 写入与选主——不过多了一层 Relay，排障时也要多核对一步 Relay 自身的连接与滞后状态，避免误以为 SB Leader 卡住了。

与此同时，在生产环境里还有一组极容易引发「连环断连雪崩」的心跳定时器值得核查：`external_ids:ovn-remote-probe-interval`（默认仅 `5000 ms`，即 5 秒）和 `NB_Global` 上的 `northd_probe_interval`。当某台宿主机或中心 `ovn-northd` 因为一次全量重算或 Raft 快照把 CPU 短暂打满 `6` 秒时，如果探测间隔还留在默认的 `5` 秒，对端 `ovsdb-server` 就会立刻认定这个连接已经死掉并主动踢断重连；而重连又会触发一次全量快照同步，反而把原本快算完的节点重新打回雪崩循环。正因如此，千节点级云平台普遍会把 `ovn-remote-probe-interval` 稳妥放宽到 `60000`–`180000 ms`（1–3 分钟），并把 `Load_Balancer`、`ACL` 等高变更表的更新节奏控制在批量事务内。

说到 `Load_Balancer` 表，它也是 OVN 能够在大规模 Kubernetes 集群（OVN-Kubernetes）里替代传统 `iptables` 模式 `kube-proxy` 的杀手锏：在 OVN 里，成千上万条 Service VIP 不会再拼成漫长线性扫描的 `iptables` 链，而是被编译进逻辑交换机与路由器的 `ct_lb_mark`（或早期 `ct_lb`）哈希流表里，直接在 `br-int` 与内核 `conntrack` 中完成 DNAT、会话保持与健康后端选路，彻底摆脱了「Service 数量翻倍、首包延迟线性暴涨」的老毛病。

接下来，我还要介绍一个在 OVN 排障里堪称神器的底层机制——**全局单调收敛序号 `nb_cfg` / `sb_cfg` / `hv_cfg`**。

因为从「CMS 写入 NB」到「最后一台宿主机 `ovs-vswitchd` 把 OpenFlow 下发完毕」完全是异步的，线上工程师最常问的一个问题就是：刚才那条 ACL 变更到底是在集群里卡死了，还是仅仅正在排队收敛？

OVN 的设计师没有让用户去猜超时时间，而是直接在 `NB_Global`、`SB_Global` 和 `Chassis_Private` 表里埋了一组单调递增计数器：

1. 每当 CMS 需要确认一次变更的端到端落地（如执行 `ovn-nbctl --wait=hv sync`），它会先把 `NB_Global.nb_cfg` 加 `1`（例如从 `1042` 变成 `1043`）；
2. `ovn-northd` 监听到变更并完成全部 `Logical_Flow` 编译写入 SB DB 后，会把 `SB_Global.nb_cfg` 推到 `1043`，并同步将 `NB_Global.sb_cfg` 更新为 `1043`；
3. 各台宿主机上的 `ovn-controller` 收到 SB 更新、完成本地 OpenFlow 流表计算并确认 `ovs-vswitchd` 经由 barrier 回复已经真正装入本地交换表后，才把自己那一行 `Chassis_Private.nb_cfg` 更新成 `1043`；
4. `ovn-northd` 持续统计所有活跃 `Chassis_Private.nb_cfg` 的最小值，只有当集群里最后一台最慢的宿主机也追上了 `1043`，它才会把 `NB_Global.hv_cfg` 抬升到 `1043`。

你可以用一条命令瞬间拆解整个集群的异步同步进度，并区分 `--wait=sb`（只等到编译写进南向库）与 `--wait=hv`（必须等到全部宿主机流表安装完毕）的语义差异。

```bash
$ ovn-nbctl get NB_Global . nb_cfg sb_cfg hv_cfg
1043
1043
1041

# 顺手找出是哪一台宿主机拖住了整个集群的 hv_cfg 后腿
$ ovn-sbctl --columns=name,nb_cfg,nb_cfg_timestamp list Chassis_Private
name                : "compute-01"
nb_cfg              : 1043
nb_cfg_timestamp    : 1734331205120

name                : "compute-02"
nb_cfg              : 1041
nb_cfg_timestamp    : 1734331148302
```

盯紧上面输出的三个数字：`nb_cfg=1043`、`sb_cfg=1043`、`hv_cfg=1041`。

只用一秒钟，你就能给出极其精准的裁决——`ovn-northd` 早就编译完写入 SB DB 了（`sb_cfg` 已经追平 `nb_cfg`），真正卡住没完成落地的，是底下那台还停在 `1041` 的 `compute-02`（时间戳也比 `compute-01` 落后了近一分钟）。

为了方便你记住这条收敛时间线是如何被精准拆成「编译 / 下发 / 落地」三段的，我把它画成了下面这张时序图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant CMS as "CMS / ovn-nbctl --wait=hv"
    participant NB as "OVN_Northbound (NB_Global)"
    participant ND as "ovn-northd"
    participant SB as "OVN_Southbound (SB_Global)"
    participant C1 as "compute-01 ovn-controller"
    participant C2 as "compute-02 ovn-controller"

    CMS->>NB: "1. 写 ACL 并置 nb_cfg=1043"
    NB-->>ND: "JSON-RPC 通知变更"
    Note over ND: "编译耗时 T_compile"
    ND->>SB: "2. 写入 Logical_Flow 并置 SB nb_cfg=1043"
    ND->>NB: "回写 sb_cfg=1043"
    par "下发与本地安装耗时 T_dist + T_install"
        SB-->>C1: "推送增量更新"
        C1->>C1: "计算并安装 OpenFlow (Barrier OK)"
        C1->>SB: "Chassis_Private.nb_cfg=1043"
    and "慢节点滞后"
        SB-->>C2: "排队/断连未同步"
        Note over C2: "停留在 nb_cfg=1041"
    end
    Note over ND: "hv_cfg = min(Chassis_Private.nb_cfg)"
    ND->>NB: "仅当全员追平后更新 hv_cfg=1043"
```

图 2 基于 nb_cfg / sb_cfg / hv_cfg 单调序号的 OVN 异步收敛时间线与瓶颈拆解

从上图中不难看出，如果 `sb_cfg` 迟迟追不上 `nb_cfg`，排查重点就在 `ovn-northd` 进程或 SB Raft Leader；如果 `sb_cfg` 秒追平而 `hv_cfg` 长期落后，查 `Chassis_Private` 一眼就能抓出掉队的局部宿主机。

我把这四层核心组件、表结构与故障域归属浓缩成了下面这张表，方便你日常排障快速检索。

| 层次/组件 | 核心表或守护进程 | 是否含物理位置信息 | 故障影响域 | 核心只读观测命令 |
| :--- | :--- | :--- | :--- | :--- |
| 逻辑层 | `OVN_Northbound`（`Logical_Switch`、`ACL`、`NAT`） | 否（纯抽象意图） | 共享控制面 | `ovn-nbctl show`、`ovn-nbctl acl-list` |
| 编译层 | `ovn-northd` + `OVN_Southbound`（`Logical_Flow`、`Datapath_Binding`） | 否（`Port_Binding` 桥接物理） | 共享控制面 | `ovn-sbctl lflow-list`、`ovn-nbctl get NB_Global . nb_cfg sb_cfg hv_cfg` |
| 物理注册与下发 | `Chassis`、`Encap`、`Port_Binding`、`Chassis_Private` | 是（绑死宿主 IP 与 `iface-id`） | 共享/局部交界 | `ovn-sbctl show`、`ovn-sbctl list Port_Binding` |
| 本地落地与转发 | `ovn-controller`、`ovs-vswitchd`、内核 `datapath` | 是（OpenFlow 与真实端口） | 局部单宿主机 | `ovn-appctl -t ovn-controller connection-status`、`ovs-ofctl dump-flows br-int` |

需要注意的是，在大规模 OVN-Kubernetes 或 Neutron 集群里，为了缓解全量推送给 SB DB 带来的内存与网络压力，往往会启用按需条件监控（`ovn-monitor-all=false`）。在这套机制下，`ovn-controller` 会在本地先沿着 `Port_Binding` 算出一个叫作 `local_datapaths` 的连通子图——比如这台机器上只要起了一台挂在 `ls-app` 的虚机，它就会自动把 `ls-app`、相连的路由器 `lr-core` 以及该路由器背后可能需要互通的对端逻辑网络纳入监控集，绝不会把集群里其他几千个毫无关系的租户流表也拉下来（你可以直接执行 `ovn-appctl -t ovn-controller debug/dump-local-datapaths` 查看本机到底订阅了哪些逻辑网络）。这在大幅省资源的同时也带来了一处排查盲点：不要因为某台机器 `br-int` 里暂时没有另一张远端网段的流表就误判它「丢了规则」，一定要先核对它到底在不在本机的 `local_datapaths` 子图里。

## 从逻辑流到 OpenFlow 物理流：Logical_Flow、tunnel_key 与 ovn-controller 编译管线

厘清了数据库里的表结构之后，接下来我们就来揭开那个让最多工程师头疼的谜题：为什么一条看起来像人话的逻辑规则，一旦落到宿主机的 `br-int` 里，就会裂变成一堆完全读不懂的寄存器魔法？

先来看一眼 `Logical_Flow` 到底长什么样。

每一条 `Logical_Flow` 记录里最核心的五个字段分别是：`logical_datapath`（指向 `Datapath_Binding`，代表它属于哪张逻辑交换机或逻辑路由器）、`pipeline`（`ingress` 入向或 `egress` 出向）、`table_id`（该逻辑流水线内的阶段编号）、`priority`（优先级），以及表达能力极强的 `match` 与 `actions` 字符串。

```bash
# 查看 ls-app 逻辑交换机中与 ACL 及二层转发相关的逻辑流（节选）
$ ovn-sbctl lflow-list ls-app | grep -E "ls_in_acl_eval|ls_in_l2_lkup" | head -n 12
  table=8 (ls_in_acl_eval     ), priority=2002 , match=(ip4 && tcp && tcp.dst == 443 && outport == @pg_app), action=(reg8[16] = 1; next;)
  table=8 (ls_in_acl_eval     ), priority=0    , match=(1), action=(next;)
  table=27(ls_in_l2_lkup      ), priority=50   , match=(eth.dst == fa:16:3e:00:00:0c), action=(outport = "vm-c-port"; output;)
  table=27(ls_in_l2_lkup      ), priority=50   , match=(eth.dst == fa:16:3e:00:00:0a), action=(outport = "vm-a-port"; output;)
```

你可以看到，哪怕没有背过 OVN 的全部阶段表，只扫一眼上面的 `table=27 (ls_in_l2_lkup)` 和 `table=8 (ls_in_acl_eval)`，你立刻就能读懂它的语义：目的 MAC 为 `fa:16:3e:00:00:0c` 时把逻辑出口设为 `"vm-c-port"`；匹配到发往 `@pg_app` 端口组 `TCP 443` 端口的报文时置位放行标志 `reg8[16] = 1` 并推进到下一阶段。

整条逻辑交换机流水线大体遵循清晰的功能推进顺序：入向依次经过端口安全检查（`ls_in_check_port_sec`，防止租户虚机伪造别人的 MAC 或 IP 发包）、ACL 与负载均衡预处理（`ls_in_pre_acl`、`ls_in_pre_lb`）、状态标志提示（`ls_in_acl_hint`，把 `ct.new`、`ct.est`、`ct.rpl`、`ct.inv` 压缩成 `reg0[7..10]` 位标志方便后续统一匹配）、ACL 评估与执行（`ls_in_acl_eval`、`ls_in_acl_action`）、ARP/ND 与 DHCP 本地代答（`ls_in_arp_rsp` 直接抑制掉大量跨机 ARP 广播），最后抵达二层查表（`ls_in_l2_lkup`）。而如果目的 MAC 指向的是逻辑路由器端口（比如 `lr-to-ls-app`），数据包甚至不会离开 `br-int`，而是经由逻辑 `patch` 口原地切换进 `lr_in_*` 三层路由流水线，依次完成 TTL 减一、L3 查表、NAT 与下一跳 MAC 改写后再吐回目标逻辑交换机的 `egress` 流水线。

这里还要特别提醒一类在高并发业务下能救命的策略区分：OVN 的 `ACL` 动作分为 `allow`、`allow-related`、`allow-stateless`、`drop` 与 `reject`。`allow-related` 会把连接送进内核 `conntrack` 跟踪回程（安全组默认语义），而对于明确允许双向通行、每秒几十万包的网关或存储流量，使用 `allow-stateless` 可以完全绕开 `conntrack` 状态表查询与锁竞争，避免把宿主机的 `nf_conntrack_max` 打穿；另外，当你碰到同一张网卡既有 `allow-related` 又有 `allow-stateless` 时，记得核查优先级顺序，因为两类动作在流水线里的交互容易引发回包误丢。

至于南北向流量如何真正走出虚拟世界，机制同样简洁：每个宿主机上如果挂载了外部物理网桥（如 `br-ex`），只需通过 `external_ids:ovn-bridge-mappings=physnet1:br-ex` 声明映射关系，`ovn-controller` 就会自动在 `br-int` 和 `br-ex` 之间拉出 patch 口对接 `localnet` 逻辑口；再配合 `chassisredirect` 网关口和节点间开启的 BFD（Bidirectional Forwarding Detection）隧道保活探测，一旦当前承接 SNAT/Floating IP 出口的网关节点失联，备用网关节点可以在亚秒级接管出口转发。

把东西向和南北向两股流量放在一起看，你就能彻底明白 OVN 分布式路由的高明之处：当 `compute-01` 上的 `vm-a`（`10.10.0.11`）跨子网访问 `compute-02` 上的 `vm-d`（`10.20.0.11`）时，因为 `lr-core` 的路由逻辑流已经提前编译进每一台计算节点的 `br-int` 里，三层 TTL 减一和 MAC 改写在源宿主机 `compute-01` 本地就已经一次性完成，报文紧接着就直接走 Geneve 隧道飞向 `compute-02`，完全不需要先绕道某台集中式网络节点走一圈发卡弯（Hairpin）；只有当流量要访问外部公网触发有状态 SNAT 时，因为回程公网包必须回到同一处持有映射状态的节点解 NAT，OVN 才会把这股南北向流量精准引向当前被选为主节点的 `chassisredirect` 网关。

同一套区分也贯穿在 OVN 的 `NAT` 表设计里：`dnat_and_snat`（常对应弹性公网 Floating IP）如果绑定了 `external_mac` 与 `logical_port`，甚至可以完全下沉到虚机所在计算节点原地分布式完成，绕开集中网关瓶颈；而纯 `snat`（多台私网虚机共享一个公网出口 IP）则默认收敛在 `chassisredirect` 网关节点上统一维护 `conntrack` 端口映射表。另外在关闭了端口安全校验或需要容忍自定义 MAC 透传的场景下，OVN 还会动用 SB DB 里的 `FDB` 表记录动态学到的未知 MAC 归属，并在静态多路由拓扑里提供 `Static_MAC_Binding` 避免反复发 ARP 查询。

需要特别交代一处版本边界：不同 OVN 主版本（如 22.x、23.x、24.x）在引入新特性后，内部逻辑表 `table_id` 和 OpenFlow 物理表偏移（比如 `ingress` 从 `table=8` 开始、`egress` 从 `table=40` 上下开始）会轻微平移，因此日常排障和写脚本时始终要盯紧括号里的阶段名称，切忌死背数字编号。

接下来，`ovn-controller` 在每台宿主机上干的核心重活，就是把这些「与物理机无关的抽象字符」翻译成 `ovs-vswitchd` 内核数据面真正认得的整数和位掩码。

在这个翻译过程里，有五套最关键的底层机制必须摸透：

1. 逻辑网段与端口名被压成整数 `tunnel_key`：`Datapath_Binding.tunnel_key` 会被塞进 OpenFlow 的 `metadata` 寄存器（区分不同子网和路由器），而 `inport` 与 `outport` 各自的 `Port_Binding.tunnel_key` 会分别塞进 `reg14`（`MFF_LOG_INPORT`）和 `reg15`（`MFF_LOG_OUTPORT`）。这就解释了我们在第一节里看到的 `metadata=0x1,reg15=0x2` 到底是在说谁。
2. `Address_Set` 与 `Port_Group` 会展开成多条或 `conjunction()` 物理流，因此 `Logical_Flow` 和 `br-int` 物理流之间是典型的一对多（甚至多对多）关系，绝对不能靠比较两边行数是否相等来判断同步是否完整。举个例子，如果一条 ACL 同时匹配 `100` 个源 IP 和 `50` 个目的端口，朴素笛卡尔积展开需要 `5,000` 条物理流；OVN 巧妙利用 OpenFlow 的 `conjunction(id, 1/2)` 与 `conjunction(id, 2/2)` 把它拆成两个维度共 `150` 条流，只有当数据包同时命中两个维度时才会触发关联动作 `conj_id=id`——而顺便带来的排查副作用就是，当你肉眼读 `br-int` 时会看到同一个 `id` 散落在三行里，必须把它们拼起来才能还原原本那一条 ACL。
3. 独立的 `ct_zone` 隔离不同租户和路由器的连接跟踪空间：虽然一台宿主机上所有虚机共用内核的 `conntrack` 大表，但为了避免不同租户私网 IP 重叠（比如两个租户都用了 `10.10.0.11`）引发串表，`ovn-controller` 会为每个本地逻辑口以及每台逻辑路由器的 SNAT/DNAT 各自动态分配一个整数 `zone`，分别存放在 `reg11`、`reg12`、`reg13` 中，随时可以用 `ovn-appctl -t ovn-controller ct-zone-list` 核查。
4. 跨宿主机转发借助 Geneve 协议的 TLV 扩展头无损透传逻辑上下文：为什么 OVN 默认强推 Geneve（UDP `6081`）而不是老派 VXLAN（UDP `4789`）？因为传统 VXLAN 只有一个 `24` 位 VNI，顶多装得下 `datapath`，装不下源和目的逻辑端口；而 Geneve 支持可变长 TLV 选项头（OVN 注册使用选项类 `0x0102`、`type=0x80`），在把 `24` 位 `datapath tunnel_key` 塞进 VNI 的同时，直接把 `15` 位 `inport` 与 `16` 位 `outport` 塞进 Geneve TLV 里。这样报文一跨过物理网络落到 `compute-02`，对端连 ARP 和 MAC 学习都不用重做，直接从包头读出精确的逻辑身份（代价是多了 `8` 字节选项头，常见总封装开销升至 `58` 字节，比 VXLAN 的 `50` 字节更吃 MTU）。
5. OpenFlow `cookie` 是反查 `Logical_Flow` 的黄金钥匙：`ovn-controller` 在生成每条 OpenFlow 物理流时，都会把对应那条 `Logical_Flow` 记录 UUID 的前 `8` 位十六进制字符原封不动写进 OpenFlow 的 `cookie=0x...` 字段。

下面我们用一组实际命令，把 `Port_Binding` 的 `tunnel_key`、`Logical_Flow` 的 UUID 前缀，以及 `br-int` 里令人望而生畏的物理流现场串成一条线给你看。

```bash
# 查出 ls-app 的 datapath tunnel_key 以及 vm-c-port 的 port tunnel_key
$ ovn-sbctl --columns=_uuid,tunnel_key,external_ids list Datapath_Binding | grep -B1 -A1 "ls-app"
_uuid               : 4e1c2b3a-0000-0000-0000-000000000001
external_ids        : {logical-switch="8f2c1a0e-1111-4000-8000-000000000001", name=ls-app}
tunnel_key          : 1

$ ovn-sbctl --columns=logical_port,tunnel_key,chassis list Port_Binding vm-c-port
logical_port        : "vm-c-port"
tunnel_key          : 2
chassis             : 9d8e7f6a-...   # 对应 compute-02

# 查出对应 Logical_Flow 的 UUID（注意前 8 位为 a7c3e910）
$ ovn-sbctl --columns=_uuid,table_id,match,actions find Logical_Flow match='\"eth.dst == fa:16:3e:00:00:0c\"'
_uuid               : a7c3e910-5b21-4f88-91cc-112233445566
table_id            : 27
match               : "eth.dst == fa:16:3e:00:00:0c"
actions             : "outport = \"vm-c-port\"; output;"

# 在 compute-01 的 br-int 里直接用 cookie 反查这条物理流
$ ovs-ofctl dump-flows br-int cookie=0xa7c3e910/-1
 cookie=0xa7c3e910, duration=482.11s, table=35, n_packets=14, n_bytes=1372, priority=50,metadata=0x1,dl_dst=fa:16:3e:00:00:0c actions=load:0x2->NXM_NX_REG15[],resubmit(,40)
```

读懂这最后一行，你在 `br-int` 里看 OVN 流表就再也没有任何「黑魔法」了：`cookie=0xa7c3e910` 精准咬合上面那条 `Logical_Flow` 的 UUID 前缀；`metadata=0x1` 就是 `ls-app` 的 `tunnel_key=1`；动作 `load:0x2->NXM_NX_REG15[]` 把逻辑出口设为 `vm-c-port` 的 `tunnel_key=2`；而后面的 `resubmit(,40)` 则把接力棒交给了物理转换表，发现 `reg15=0x2` 位于远端 `compute-02`，于是装上 Geneve 封装头发往隧道口。

反向操作同样顺手：如果你在抓包或 `ofproto/trace` 里撞上了一条陌生流表的 `cookie=0xb2104f88`，直接执行 `ovn-sbctl lflow-list | grep b2104f88`，一秒就能揪出它来自哪张逻辑表甚至 `northd.c` 的哪一行源码。在读 `br-int` 物理表尾端时，还有最后两张与物理硬件直接打交道的固定表值得认脸：`table=64` 负责阻止报文原路弹回 `inport`（除非显式置位了 `flags.loopback` 允许发卡弯转发），而 `table=65` 则是整套逻辑管道的终点出口——它把 `reg15` 里的逻辑目的端口最终翻译成 `ovs-ofctl show br-int` 里的真实 OpenFlow 端口号（例如 `output:3` 投递给本地 `tap-a`，或者送给 `genev_sys_6081` 经隧道发往远端宿主机）。

另外在配置跨机隧道选项时，别忘了留意 `csum="true"`（开启外层 UDP 校验和）与 `external_ids:ovn-encap-tos`（透传外层 QoS DSCP 标记）这两个开关：现代网卡大多支持外层 UDP 校验和硬件卸载，打开 `csum="true"` 能提前拦住物理链路上的静默位翻转，但如果遇到某些老旧物理网卡驱动不支持 Geneve 外层校验和卸载，反而会导致单机吞吐暴跌或软中断飙升，排查跨机性能退化时记得拿 `ethtool -k` 核对一下。平时执行 `ovs-ofctl dump-flows br-int` 如果看到满屏 `in_port=3` 搞不清对应哪台虚机网卡，最快的办法就是先敲 `ovs-ofctl show br-int | grep "(3)"`（或者带上 `--names` 参数直接按端口名显示），立刻能把数字还原成 `tap-a`。

为了把这条「逻辑名词 → 整型寄存器 → Geneve TLV → 远端端口」的完整编译过程钉在你的脑海里，我画了下面这张结构图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph L["逻辑层（SB Logical_Flow）"]
        LF["table=27 ls_in_l2_lkup<br/>eth.dst == fa:16:3e:00:00:0c<br/>outport = vm-c-port; output;"]
        UUID["UUID 前 8 位<br/>a7c3e910"]
    end
    subgraph MAP["绑定映射（SB Binding）"]
        DPB["Datapath_Binding<br/>ls-app -> tunnel_key=1"]
        PB["Port_Binding<br/>vm-c-port -> tunnel_key=2<br/>chassis=compute-02"]
    end
    subgraph P["物理层（compute-01 br-int）"]
        OF["cookie=0xa7c3e910<br/>metadata=0x1, dl_dst=...0c<br/>load:0x2->REG15, resubmit"]
        TUN["Geneve 隧道封装<br/>VNI=1, Option 0x0102<br/>inport=1, outport=2"]
    end
    LF -->|"编译翻译"| OF
    UUID -.->|"写入 cookie"| OF
    DPB -.->|"metadata=0x1"| OF
    PB -.->|"REG15=0x2"| OF
    OF -->|"远端 chassis 查表"| TUN

    classDef l fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef m fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef p fill:#44475a,stroke:#8be9fd,color:#f8f8f2

    class LF,UUID l
    class DPB,PB m
    class OF,TUN p
```

图 3 OVN Logical_Flow 经 tunnel_key 绑定与 cookie 映射编译为 OpenFlow 物理流及 Geneve 头的过程

如上图所示，顺着 `cookie` 正向或反向穿透逻辑与物理层之后，顺带还要认识近年来 OVN 性能工程里最核心的内部引擎：**增量处理引擎（Incremental Processing Engine，简称 I-P）**。

早期 `ovn-controller` 和 `ovn-northd` 只要收到一点风吹草动（哪怕只是某台无关机器新起了一个容器）就会把整张流表推倒重算一遍，CPU 瞬间拉满、流表下发滞后几十秒。

现代 OVN 在两个进程里都引入了依赖图驱动的 I-P 引擎，只有真正受影响的局部节点才会触发增量更新；不过，一旦遇到某些尚未完全增量化的变更（比如大面积改动复杂 `Address_Set`、极端高频刷新 `Load_Balancer` 或某些跨表约束变化），引擎依然会退化到全量重算（`recompute`）。

当你怀疑某台宿主机 `ovn-controller` 或中心 `ovn-northd` 变慢时，只需要敲下下面两条命令查看统计，就能看清它是不是一直在反复触发全量重算。

```bash
$ ovn-appctl -t ovn-controller inc-engine/show-stats | grep -E "Node:|recompute|compute" | head -n 9
Node: lflow_output
  recompute: 12
  compute: 486
  cancel: 0
Node: runtime_data
  recompute: 4
  compute: 392
  cancel: 0

$ ovn-appctl -t ovn-controller ct-zone-list | head -n 6
vm-a-port 1
lr-core-dnat 2
lr-core-snat 3

$ ovn-appctl -t ovn-controller lflow-cache/show-stats
Enabled: true
Cache entries: 1842
Memory usage: 4128 KB
```

你可以重点关注 `recompute` 与 `compute` 的比例：健康稳态下，`compute`（增量计算）应该远远高于 `recompute`（全量重算）；如果某段时间内 `lflow_output` 节点的 `recompute` 计数疯涨，那就说明控制面正被某种不支持增量的高频变更打得喘不过气来，往往也会连带拖慢我们刚才看到的 `Chassis_Private.nb_cfg` 收敛节奏。同时留意 `lflow-cache/show-stats` 的内存水位：为了省去重复解析 `Logical_Flow` 语法树的 CPU 开销，`ovn-controller` 会把解析结果缓存在本地内存，在规则规模极巨的节点上如果该缓存无节制膨胀，也会变成宿主机内存吃紧的隐性来源。

## 排障利器 ovn-trace 与 ofproto/trace：四层贯通定位断裂点

理解了编译管线，我们终于可以把整套知识转化为一线排障时最锋利的武器：`ovn-trace`。

过去在传统 OVS 下，想搞明白一个包会在交换机里撞上哪条规则，我们直接用 `ovs-appctl ofproto/trace`。

但在 OVN 世界里，如果一开始就对着几十张 OpenFlow 物理表发呆，效率低得令人发指。

为此，OVN 专门在控制面提供了一个与物理流脱钩的逻辑仿真器 `ovn-trace`——你只需要告诉它「逻辑交换机是谁、模拟报文从哪个逻辑端口进来、源目的 MAC/IP/端口是什么」，它就会直接读取 SB DB 里的 `Logical_Flow`、`Port_Binding`、`Datapath_Binding` 和 `MAC_Binding`，替你从 `ingress` 第一阶段一直模拟跑到目标逻辑出口（甚至跨逻辑路由器完成三层选路），逐跳印出命中了哪条逻辑流、执行了什么动作。

下面我们演示一条针对 `vm-a-port` 访问 `vm-c-port`（ICMP Ping）的排查命令，假设业务方刚刚投诉这两个地址之间彻底不通。

```bash
$ ovn-trace --detailed ls-app 'inport == "vm-a-port" && eth.src == fa:16:3e:00:00:0a && eth.dst == fa:16:3e:00:00:0c && ip4.src == 10.10.0.11 && ip4.dst == 10.10.0.21 && ip.ttl == 64 && icmp4.type == 8'
# icmp,reg14=0x1,vlan_tci=0x0000,dl_src=fa:16:3e:00:00:0a,dl_dst=fa:16:3e:00:00:0c,nw_src=10.10.0.11,nw_dst=10.10.0.21,nw_tos=0,nw_ecn=0,nw_ttl=64,icmp_type=8,icmp_code=0

ingress(dp="ls-app", inport="vm-a-port")
----------------------------------------
 0. ls_in_check_port_sec (northd.c:8921): 1, priority 50, match=(1), action=(reg0[15] = check_in_port_sec(); next;)
...
 6. ls_in_pre_acl (northd.c:6120): ip, priority 100, match=(ip), action=(reg0[0] = 1; next;)
 7. ls_in_acl_eval (northd.c:6845): reg0[7] == 1 && (inport == @pg_app && ip4 && icmp4), priority 2002, action=(reg8[16] = 1; next;)
 8. ls_in_acl_action (northd.c:7102): reg8[16] == 1, priority 1000, action=(reg8[16] = 0; reg8[17] = 0; reg8[18] = 0; ct_commit { ... }; next;)
27. ls_in_l2_lkup (northd.c:9401): eth.dst == fa:16:3e:00:00:0c, priority 50, action=(outport = "vm-c-port"; output;)

egress(dp="ls-app", inport="vm-a-port", outport="vm-c-port")
------------------------------------------------------------
 0. ls_out_pre_acl (northd.c:6124): ip, priority 100, match=(ip), action=(reg0[0] = 1; next;)
 5. ls_out_acl_eval (northd.c:6890): reg0[7] == 1 && (outport == @pg_restrict && ip4), priority 2001, action=(reg8[17] = 1; next;)
 6. ls_out_acl_action (northd.c:7118): reg8[17] == 1, priority 1000, action=(drop;)
    /* drop */
```

看清最后那三行输出没有？甚至连 `northd.c` 的源码行号和命中的端口组 `@pg_restrict` 都给你明明白白贴了出来：去程报文一路绿灯穿过 `ls_in_check_port_sec`、`ls_in_acl_eval` 和 `ls_in_l2_lkup`（选中了 `"vm-c-port"`），结果一踏进 `egress` 流水线的 `ls_out_acl_eval`，就因为 `vm-c-port` 被错挂进了 `@pg_restrict` 端口组而被置上丢弃标志 `reg8[17] = 1`，最终在 `ls_out_acl_action` 被干净利落地 `drop` 掉了。

如果排查的是有状态连接的回程报文，或者想验证新建连接在跨子网逻辑路由上的行为，还可以给 `ovn-trace` 加上 `--ct=new` 或 `--ct=est` 参数分别模拟首包与已建立连接状态；在大型集群里查只读追踪时，记得顺手加上 `--no-leader-only` 以免请求全部打在 SB Raft Leader 身上。

```bash
# 跨子网三层追踪示例：查看 lr-core 上的路由与 MAC_Binding 查找
$ ovn-trace --minimal --ct=new ls-app 'inport == "vm-a-port" && eth.src == fa:16:3e:00:00:0a && eth.dst == fa:16:3e:ff:00:01 && ip4.src == 10.10.0.11 && ip4.dst == 10.20.0.11 && ip.ttl == 64 && tcp.dst == 443'
ct_next(ct_state=new|trk) {
    ct_next(ct_state=new|trk) {
        ip.ttl--;
        eth.src = fa:16:3e:ff:00:02;
        eth.dst = fa:16:3e:00:00:22;
        output("vm-d-port");
    };
};
```

你可以重点看跨子网追踪里的 `eth.src` 与 `eth.dst` 改写以及 `ip.ttl--`：如果某个外部网关或跨网段目标突然不通，而在 `ovn-trace` 里卡在了 `get_arp(outport, reg0)` 且没有改写出 `eth.dst`，那下一步就应该立刻运行 `ovn-sbctl list MAC_Binding` 检查动态 ARP 学习表项是否缺失或陈旧（现代 OVN 已支持给路由器配置 `mac_binding_age_threshold` 自动淘汰过期项，避免网关切机后流量长期黑洞）。

在实战敲 `ovn-trace` 时还有三个新手必踩的语法细节：第一，表达式里必须填全正确的 `inport`、`eth.src` 与 `eth.dst`——如果源 MAC 和端口配置不符，报文会在第 0 阶段就被 `ls_in_check_port_sec` 无声丢掉；如果跨子网却忘了把 `eth.dst` 写成逻辑路由器接口 MAC，它压根不会进入 `lr_in_*` 三层流水线。第二，当多张网络里出现同名对象导致报错时，改用 UUID 或加上 `--friendly-names=false` 更稳妥。第三，如果想要直接验证逻辑流在某台宿主机上的 OpenFlow 翻译线索，在较新版本的 OVN 里还可以给 `ovn-trace` 附带 `--ovs` 选项一并打印出对应的 OpenFlow 动作线索；同时记住，有状态回包路径要显式传 `--ct=est`（或 `--ct=inv` 复现非对称丢包），否则默认停在 `ct_next` 边界不会继续往下推演。

不过，说到这里我必须把 `ovn-trace` 的硬边界钉死在心头：**`ovn-trace` 只在控制面模拟 SB DB 里的 `Logical_Flow`（逻辑/编译层），它完全不知道目标宿主机上的 `ovn-controller` 是否断连、物理 OpenFlow 是否真的装进了 `br-int`、本地内核 `conntrack` 表有没有被打爆，也看不到物理网卡和交换机有没有丢包。**

举三个典型的线上翻车案例，你马上就能体会到把「逻辑仿真」与「物理实证」串联起来的必要性。

先看案例 A（单宿主机局部断裂）：业务报障 `vm-a` 访问 `vm-c` 不通，你跑了一遍 `ovn-trace`，屏幕最后漂亮地印出了 `output("vm-c-port")`——一切看起来无比完美，可业务就是超时。按四层排查法立刻往下走第三层：查 `ovn-nbctl get NB_Global . nb_cfg sb_cfg hv_cfg` 和 `Chassis_Private`，发现 `compute-02` 的 `nb_cfg` 落后了一大截；再登录 `compute-02` 核查 `ovs-vsctl get open_vswitch . external_ids:ovn-remote external_ids:ovn-encap-ip external_ids:ovn-encap-type` 与 `ovn-appctl -t ovn-controller connection-status`，屏幕吐出 `connecting`（与 SB DB 或 Relay 失联）——于是真相大白：不是规则写错了，而是 `compute-02` 本地施工队断网失联了，手里捧着的还是旧流表。此时如果再去 NB DB 里把 ACL 删了重加十遍，不仅毫无用处，反而白白增加控制面负担。

再看案例 B（共享控制面堆积）：一次大批量策略发布之后，几十台宿主机同时反馈新创建的虚机连不上网络。按影响面判据直接跳过单机排查，直查 `NB_Global`，看到 `nb_cfg` 已经一路飙到 `1105`，可 `sb_cfg` 却死死停在 `1082` 不动了。这就是典型的「还没生效（排队积压）」或 `ovn-northd` 故障，紧接着查 `ovn-northd` 进程 CPU、`SB DB` Raft Leader 状态以及 `ovn-appctl -t ovn-northd inc-engine/show-stats`，立刻就能区分到底是 `ovn-northd` 假死还是并发写入触发了全量重算排队；若同时牵扯南北向公网不通，顺手跑一条 `ovn-sbctl list BFD` 核查网关隧道保活状态，往往能瞬间发现主网关节点已经跌入 `down` 状态。

与此同时，OVN 还给线上静默丢包留了一把极其顺手的审计钥匙：**ACL 丢包日志（`--log`）**。当你怀疑某条复杂安全组或默认拒绝规则偷偷杀掉了真实业务包，却又不想在高负载节点上长时间挂 `tcpdump` 时，可以在获得变更授权后为目标 `ACL` 打开 `log=true` 并打上易读的 `name` 标记（以及必要的 `meter` 限速防止打爆日志盘）。此后任何撞上这条 `ACL` 的报文都会通过慢路径 `packet-in` 送至本地 `ovn-controller`，并在 `/var/log/ovn/ovn-controller.log` 里清清楚楚吐出命中的规则名、源目的 IP、端口和协议类型；配合 `ovn-appctl -t ovn-controller coverage/show` 查看 `lflow_run`、`pinctrl_recv` 与 `ofctrl_put` 计数速率，你甚至能直观感知控制器到底有没有被慢路径日志或异常 ARP/DHCP 风暴拖慢。

最后看案例 C（逻辑全通、物理断流）：`ovn-trace` 输出 `output("vm-c-port")`，`hv_cfg` 追平，`ovn-installed="true"`，于是我们登录 `compute-01` 祭出 `ovs-appctl ofproto/trace br-int` 核对真实宿主机上的 OpenFlow 转换路径。顺带补一句负载均衡 VIP 不通时的常见捷径：如果业务投诉的是访问某个 Service VIP 超时，别忘了先敲 `ovn-nbctl lb-list` 和 `ovn-sbctl list Load_Balancer` 核实 VIP 对应的后端池里是否真的挂着健康 IP、端口和协议是否一致；如果后端池已经是空的，在 `ovn-trace` 里往往会直接撞上 `ls_in_lb` 或 `lr_in_dnat` 后的 `reject`/`drop` 动作。

```bash
# 在 compute-01 上执行物理宿主 OpenFlow 追踪（可带上 ct_state=new,trk）
$ ovs-appctl ofproto/trace br-int in_port=tap-a,dl_src=fa:16:3e:00:00:0a,dl_dst=fa:16:3e:00:00:0c,icmp,nw_src=10.10.0.11,nw_dst=10.10.0.21
...
Datapath actions: ct(zone=1,nat),recirc(0x4a)
```

如果 `ofproto/trace` 最终同样给出了指向 `genev_sys_6081` 的 `set(tunnel(...))` 转发动作（若要追完 `recirc` 后续动作，还可以顺手对照 `dpctl/dump-flows` 里对应 `recirc_id` 的真实缓存行，确认最终没有变成 `drop`），可业务大包依然死得悄无声息——这时就完美接回第 06 篇的双端同步 `tcpdump` 了：挂在 `eth0` 抓取 `udp port 6081`，十有八九会抓出物理防火墙误封了 UDP `6081` 端口，或者 Geneve `58` 字节开销把某台 MTU `1500` 的虚机推进了第 06 篇实验二演示过的黑洞。

我把这套在 OVN 里永不迷路的四层排查流程画成了下面这张决策图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S["报障：vm-a 到 vm-c 不通"] --> Q0{"影响面评估：<br/>多机同时异常还是单机异常？"}
    Q0 -->|"多机同时异常（共享域）"| L1["层 1：查 NB_Global<br/>nb_cfg / sb_cfg / hv_cfg<br/>与 OVSDB Raft / northd"]
    Q0 -->|"单机异常（局部域）"| L2["层 2：查逻辑层与编译层<br/>ovn-nbctl 确认意图<br/>ovn-trace --detailed 仿真"]
    L1 -->|"sb_cfg 滞后"| FIX1["排查 ovn-northd / Raft Leader<br/>禁止反复重试下发"]
    L1 -->|"sb_cfg 正常、hv_cfg 滞后"| L3
    L2 -->|"逻辑层即 drop"| FIX2["修正 ACL / Port_Group / Router<br/>核对 northd.c 命中规则"]
    L2 -->|"逻辑层 output 放行"| L3["层 3：查绑定与代理同步<br/>Port_Binding.chassis 与 ovn-installed<br/>ovn-controller connection-status"]
    L3 -->|"失联 / 未绑定 / 滞后"| FIX3["修复 ovn-controller 连接<br/>或核查 iface-id 外部标识"]
    L3 -->|"全部对齐已落地"| L4["层 4：物理数据面实证<br/>ofproto/trace + dpctl/dump-flows<br/>+ 双端同步 tcpdump（回扣第 06 篇）"]

    classDef q fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef layer fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef fix fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class S,Q0 q
    class L1,L2,L3,L4 layer
    class FIX1,FIX2,FIX3 fix
```

图 4 融合影响面判据与 ovn-trace / ofproto/trace 的 OVN 四层排查决策流程

从上图中不难看出，第 06 篇里用双端抓包定位「单向不通」「MTU 黑洞」和「跨机隧道中断」的功夫在 OVN 下非但没有作废，反而成了第 4 层最权威的终局铁证；变化的只是我们不再一上来就扎进 `br-int` 的物理流表里硬啃 `reg14`/`reg15`，而是先站在语义最清晰的逻辑层把前三环筛得干干净净。

为了让你在凌晨值班面对 OVN 告警时能闭着眼睛按顺序排下去，我把整套动作浓缩成五步纯只读速查清单：第一步用 `ovn-nbctl get NB_Global . nb_cfg sb_cfg hv_cfg` 判定是共享控制面堆积还是单机落后；第二步用 `ovn-sbctl --columns=name,nb_cfg list Chassis_Private` 圈出掉队节点并核查 `ovn-controller connection-status`；第三步用 `ovn-trace --detailed --no-leader-only` 验证逻辑层到底放行还是 `drop`；第四步在异常节点跑 `ovs-appctl ofproto/trace br-int` 与 `ovn-appctl -t ovn-controller coverage/show`（外加 `ovs-appctl upcall/show` 与 `dpctl/show -s` 确认内核 datapath 没发生丢包或 cache miss 暴涨）；第五步才是在锁定的 `tap` 与 `eth0` 上挂起带 BPF 过滤器的双端同步 `tcpdump`，抓 `udp port 6081` 解开 Geneve 封装的最后一层底牌。顺便提醒一句：即使 `ovn-trace` 全通，它也绝对看不见本地内核 `conntrack` 满表、物理交换机 ACL 或 NIC CRC 错包——永远要让第 4 步和第 5 步给终局结论盖章。

## OVN 下的实验禁忌、收敛观测与架构迁移边界

在收束本专栏最后一篇正文之前，我们把视角拉回工程实践与架构演进，交代清楚 OVN 环境里必须避开的三个大坑，以及团队从传统 ML2/OVS 迁向 OVN 时的能力交接账单。

第一个大坑是**绝对不要在宿主机上直接修改 `br-int` OpenFlow 流表来做故障实验或临时热修**。

传统 OVS 时代不少工程师习惯临时敲一条 `ovs-ofctl add-flow` 把某段流量挡住测试一下效果，或者改个动作应急止血；但在 OVN 里，`ovn-controller` 会持续对照 SB DB 进行状态对齐——一旦触发重算、`ovs-vswitchd` 重连或者邻居端口变更，你手工插进去的临时规则就会被无声无息地擦除覆盖，轻则让实验结果莫名其妙中途消失，重则制造出「改的时候通了、半小时后半夜又断了」的幽灵故障。

一切受控实验与临时阻断，都必须回到 `OVN_Northbound` 声明层去执行（例如新增一条高优先级的临时 `ACL` 并加好命名备注与回滚单，同时用 `--wait=hv` 观察收敛耗时，实验结束后立即删除并再次核对 `hv_cfg` 追平）。

同时还要留心一项共享资源副作用：在 OVN 下做高频变更实验不像单机改一条静态流表那样零成本，每一次写入都会进入 NB Raft 日志、触发 `ovn-northd` 编译再向全集群广播。因此涉及规则变更的实验务必选择业务低峰期，并严格控制单次变更规模。

第二个大坑是**把「还没生效」误判为「不会生效」，然后疯狂重试下发规则**。

正如我们在第 2 章拆解的那样，声明式异步架构里，一次变更从写入 NB DB 到全量宿主机生效存在天然的收敛窗口（`T_compile + T_dist + T_install`），且这个窗口会随着集群节点数、规则总量和并发变更压力而拉长。

如果 CMS 或运维脚本在变更后零等待就去拨测，或者看见没通就一股脑地「重新全量同步所有规则」，只会往已经排起长队的 `ovn-northd` 与 OVSDB Raft 日志里再倒一桶油。

正确的判断动作是先看 `nb_cfg / sb_cfg / hv_cfg` 是否在稳步推进：正在推进就耐心等待收敛，彻底停滞就顺着卡住的那一层修组件。

第三个大坑则是**忽略 OVN 分布式特性与 Geneve 封装引入的新边界**。

在 OVN 里，不仅东西向二三层路由和 SNAT/DNAT 可以分布式就近处理，连我们在第 05 篇聊过的 DHCP 应答也可以彻底绕开传统的独立 `qdhcp` 命名空间，由每台宿主机上的 `ovn-controller` 通过 `put_dhcp_opts` OpenFlow 动作在本地直接截获发往 UDP `67` 的 DHCP Discover/Request 报文，经慢路径 `packet-in` 读取 `DHCP_Options` 拼装 OFFER/ACK 后原地 `packet-out` 注回虚机网卡（IPv6 场景则对应 `put_dhcpv6_opts` 或内置 RA 通告）。你可以用下面这两条只读命令检查逻辑交换机端口挂的到底是不是正确的 DHCP 选项集：

```bash
$ ovn-nbctl list DHCP_Options
_uuid               : 2f4a8e11-...
cidr                : "10.10.0.0/24"
options             : {dns_server="{10.0.0.2}", lease_time="43200", mtu="1442", router="10.10.0.1", server_id="10.10.0.1", server_mac="fa:16:3e:ff:00:01"}

$ ovn-nbctl get Logical_Switch_Port vm-a-port dhcpv4_options
2f4a8e11-...
```

仔细看 `options` 里的 `mtu="1442"` 这一项——它直接对应了底层 `1500` 字节减去 Geneve `58` 字节开销后的安全内层值；如果新建虚机拿到 IP 后却立刻跌进第 06 篇实验二那种大包黑洞，十有八九是这里的 `mtu` 漏配或镜像里的 `cloud-init`/DHCP 客户端忽略了 Option 26。至于 Metadata 服务，在 Neutron ML2/OVN 集成下通常由每台宿主机上的 `ovn-metadata-agent` 为本机承载的网络创建极简 `ovnmeta-<uuid>` 命名空间，里面挂着一个 `type=localport` 的专用逻辑口（监听 `169.254.169.254:80`）并通过本地 HAProxy 代理回后端 Nova Metadata API——因为它是 `localport`，既不需要穿越 Geneve 隧道，也不会把整个集群的初始化流量压在单台网络节点上。

另外在日常做只读诊断时还有一项保护 Raft Leader 的好习惯：无论是脚本巡检还是人工跑 `ovn-sbctl list Logical_Flow`、`ovn-trace` 这类高开销读操作，只要不需要强一致性写入，尽量加上 `--no-leader-only` 参数把查询分散到 Follower 节点或 Relay 节点上执行；只有在真正确认集群主备失同步或怀疑某节点陈旧时，才临时回查 Leader。这确实消灭了传统集中式网络节点单点故障域，但也意味着排障时不能再盲目去翻找旧的 `qrouter` 或集中式 `qdhcp` 节点，而要回到 `DHCP_Options` 逻辑表、`localport` 和本地 `ovn-metadata-agent` 状态去确认；此外在部分渐进迁移的混合环境里，可能同时存在老子网走 OVS/VXLAN（安全内层 MTU `1450`）、新子网走 OVN/Geneve（带 TLV 时常见安全内层 MTU `1442`），排查第一秒一定要先核实当前虚机归属的到底是哪一套网络后端与哪一份 MTU 口径。

最后补充一条生产容灾里常被拍脑袋搞错的边界：两座数据库的备份与重建权重截然不同。**`OVN_Northbound` 是整个虚拟网络唯一权威的意图源头（Source of Truth），务必借助 `ovsdb-client backup` 做好定期快照与异地留存**；而 `OVN_Southbound` 里的 `Logical_Flow` 绝大部分都只是 `ovn-northd` 根据 NB DB 编译出来的派生状态，万一 SB DB 损坏需要重建，真正丢失的主要是 `MAC_Binding`、`FDB` 等运行期动态学习的临时条目（随流量重新学习即可恢复），以及需要各计算节点 `ovn-controller` 重连重新注册上报的 `Chassis` 与 `Port_Binding`——认清「谁是源头、谁是派生」，灾难恢复时才不会手忙脚乱。另外，上层云管在往 NB DB 写对象时通常会把业务 ID 塞进每张表的 `external_ids` 字段（例如 OpenStack 会记录 `neutron:network_name`、`neutron:security_group_rule_id`，而 OVN-Kubernetes 会记录命名空间与 Pod 名称）；当你用 `ovn-sbctl` 或 `ovn-trace` 顺藤摸瓜查出某条奇怪规则的 UUID 后，别忘了顺手看一下它的 `external_ids`，它往往才是把网络故障瞬间对应回上层哪张工单、哪个租户或哪一条业务策略的最后一块拼图。

为了方便你在团队技术评审或迁移演练时快速对齐认知，我把传统 ML2/OVS 与 OVN 在关键运维维度上的差异整理成了下面这张对照表，并在最后附上一张排障工具链迁移图。

| 对比维度 | 传统 ML2/OVS 方案 | OVN 声明式方案 | 迁移时的排查动作调整 |
| :--- | :--- | :--- | :--- |
| 控制面范式 | 中心服务经消息队列逐台 agent 下发 | NB/SB 数据库 + `ovn-northd` 编译 + `ovn-controller` 落地 | 从「读消息队列与 agent 日志」转向「查 NB/SB 与 `nb_cfg`」 |
| 排障默认起点 | `br-int` / `br-tun` OpenFlow 流表 | `OVN_Northbound` 意图 + `ovn-trace` 逻辑仿真 | 先用 `ovn-trace` 确认逻辑，再用 `cookie` 反查 `br-int` |
| 跨机隧道协议 | 常见 VXLAN（UDP `4789`，`+50B`） | 默认 Geneve（UDP `6081`，含 TLV 常 `+58B`） | 核对物理放行端口与真实抓包 MTU 开销 |
| 规则数量关系 | 流表近似直接映射配置规则 | `Logical_Flow` 与 OpenFlow 为一对多/`conjunction` 展开 | 禁止对比流表行数；按目标节点与 `cookie` 逐项核实 |
| 变更实验入口 | 可在隔离桥验证流表动作 | 严禁直改 `br-int`；必须在 NB 层变更并观察收敛 | 实验自带低峰时段约束，防止压高 `ovn-northd` 重算 CPU |

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph OLD["传统 ML2/OVS 排查路径"]
        O1["Neutron DB / MQ"] --> O2["neutron-openvswitch-agent"]
        O2 --> O3["直观 br-int / br-tun 流表"]
        O3 --> O4["dpctl / tcpdump（UDP 4789）"]
    end
    subgraph NEW["OVN 声明式排查路径"]
        N1["OVN_Northbound<br/>意图声明"] --> N2["ovn-northd + ovn-trace<br/>逻辑流与绑定"]
        N2 --> N3["ovn-controller + cookie<br/>寄存器编译与收敛"]
        N3 --> N4["ofproto/trace + dpctl<br/>+ tcpdump（Geneve 6081）"]
    end

    classDef old fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef new fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class O1,O2,O3,O4 old
    class N1,N2,N3,N4 new
```

图 5 从传统 ML2/OVS 到 OVN 声明式后端的排障入口与工具链迁移对照

从上图中不难看出，从传统方案迁到 OVN 时，团队最容易犯的错就是「只教怎么创建资源、不明确哪些旧经验已经失效」。

因此，任何一次正式切换前，至少应该完成五项准备核验：确认 `ovn-nbctl`、`ovn-sbctl` 与 `ovn-trace` 只读查询权限可用；将 `nb_cfg`–`hv_cfg` 差值、Raft `Term` 变更和 `recompute` 速率纳入监控告警基线；核对新旧混跑边界与 Geneve `6081` / MTU `58B` 口径；明确哪些旧技能原样保留（`tcpdump`、MTU 算账、`conntrack`、分段排除）以及哪些入口必须切换；并在上线前至少跑通一次覆盖「逻辑层 `drop` + 单宿主失联 + 物理封装阻断」三类故障的演练。

关于 OpenStack Neutron 中 ML2/OVN 的控制面集成、分布式路由器（DVR 与 OVN 对比）以及安全组架构演进，你可以结合 [[云原生/OpenStack/07 Neutron 进阶——VXLAN、DVR 与安全组|Neutron 进阶]] 与 [[云原生/OpenStack/06 Neutron 架构——ML2、OVS 与网络命名空间|Neutron 架构]] 一起对照阅读。而如果将来你在 Kubernetes 集群里遇到基于 OVN 的容器网络（OVN-Kubernetes），今天学到的整套 `NB`/`SB`、`Logical_Flow`、`cookie` 与 `ovn-trace` 心智模型几乎可以原封不动直接复用；同时，在真实线上巡检里记得周期性把 `ovn-nbctl list Address_Set` 里膨胀过快的巨大集合（比如误把成千上万个零散 Pod IP 塞进单条 ACL 而不是按网段聚合）和长期未清理的陈旧 `MAC_Binding` 纳入治理，因为声明式网络虽然替你屏蔽了逐台下发流表的机械劳动，却依然要求平台工程师敬畏每一条策略编译成底层的空间与重算成本；平时登录堡垒机或控制节点执行巡检命令时，别忘了先确认 `OVN_NB_DB` 与 `OVN_SB_DB` 环境变量指向的集群地址和 TLS 证书路径完全一致，避免在多套并存环境里查错集群却浑然不觉。

## 总结

在今天这篇文章中，我为你详细讲解了 OVN 如何把虚拟网络控制面改造成「声明式逻辑网络 + 集中式编译 + 分布式落地」的三层架构，以及我们在这种新架构下该如何重建从意图到物理转发的排查路径。

回顾全文的核心链条，我们先拆解了传统 ML2/OVS 在千节点规模下的消息风暴与单点瓶颈，并说明 OVN 如何借助单 `br-int` 模型精简掉 `qbr` 与 `br-tun` 多余跳数；接着用「设计图纸、施工图与施工队」的映射厘清了 `OVN_Northbound`、`ovn-northd`、`OVN_Southbound` 与 `ovn-controller` 的角色分工和共享/局部故障域边界，剖析了 OVSDB Raft、原子事务、版本对齐开关、`Port_Binding` 类型体系、Relay 扇出、`ovn-installed` 以及 `nb_cfg / sb_cfg / hv_cfg` 单调序号如何把异步收敛拆成可度量的「编译 / 下发 / 落地」三段；随后揭开了 `br-int` 里 `metadata`、`reg14/reg15`、`conjunction()`、`ct-zone`、东西向分布式路由、`chassisredirect` 网关、Geneve TLV 扩展头与 OpenFlow `cookie` 之间的精确编译关系，并借由 `ovn-trace`、ACL 丢包日志、`ofproto/trace` 与 `Chassis_Private` 串起了一套四层排障决策树，澄清了「不可直改流表」「区分未生效与不会生效」以及 NB/SB 容灾权重差异等实战红线。

至此，我们整个《云网络数据面与故障定位》专栏的七篇正文也全部收官了：从第 01 篇的六段报文路径、第 02 篇的 OVS 两面机制、第 03 篇的 Overlay 与 MTU 算账、第 04 篇的安全组与 `conntrack` 状态机、第 05 篇的 DHCP/Metadata/cloud-init 启动依赖，到第 06 篇的三组受控抓包实验，再到今天第 07 篇的 OVN 声明式控制面，贯穿始终的底层哲学其实只有一句话：架构即权衡，复杂性不会消失只会转移——当你把控制面从逐台流表升级为声明式编译时，你的排障入口也必须同步从「直读交换机」转移到「逐层穿透逻辑、编译与物理」，而亲手验证过的证据链永远是最值得信赖的罗盘。

## 参考资料

1. Open Virtual Network (OVN) Official Documentation, *ovn-architecture(7)*: https://www.ovn.org/support/dist-docs/ovn-architecture.7.html
2. OVN Schema & Tools Reference, *ovn-nb(5)*, *ovn-sb(5)*, *ovn-trace(8)*: https://www.ovn.org/support/dist-docs/
3. J. Gross, I. Ganga, T. Sridhar, *RFC 8926: Geneve: Generic Network Virtualization Encapsulation*: https://datatracker.ietf.org/doc/html/rfc8926
4. OpenStack Documentation, *Networking (Neutron) with ML2/OVN Driver*: https://docs.openstack.org/neutron/latest/admin/ovn/
5. Open vSwitch Documentation, *OpenFlow & Incremental Processing*: https://docs.openvswitch.org/en/latest/
6. OVN-Kubernetes Official Architecture Documentation: https://ovn-kubernetes.io/
