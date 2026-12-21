---
title: "06 Neutron 架构——ML2、OVS 与网络命名空间"
date: 2026-12-16
tags: [OpenStack, 网络, 软件架构, 虚拟化, 云原生]
keywords: [Neutron, ML2, TypeDriver, MechanismDriver, PortBinding, OVS, NetworkNamespace, qrouter, qdhcp, device_owner, vnic_type]
aliases: [Neutron控制面架构, ML2插件与PortBinding契约]
---

# 06 Neutron 架构——ML2、OVS 与网络命名空间

**摘要：**

在 Nova 把虚拟机调度并拉起来之后，接下来的关键问题是这台虚拟机到底靠什么拿到一张合法的虚拟网卡、分配到可重叠的多租户 IP 地址，又怎么把虚拟网络的声明翻译成各台计算节点上的网桥和命名空间。本文明确把讨论边界划在 Neutron 控制面抽象层：沿着「`nova-network` 为何撞墙与 `api_workers`/`rpc_workers` 架构拆分 → 四大核心对象、`device_owner` 与可扩展属性契约 → ML2 的 `TypeDriver` 与 `MechanismDriver` 正交分解及 `precommit`/`postcommit` 事务铁律 → Nova 与 Neutron 握手的 `Port Binding` 五字段、`network-vif-plugged` 回调与热迁移多端口绑定 → Agent 与网络命名空间落地总览及控制面分诊边界」一路拆透。至于报文离开虚机网卡后的逐跳抓包、OVS datapath 流表缓存、Overlay MTU 分片实验与 `conntrack`/NAT 连接异常调试，则明确交给相邻的 [[云原生/云网络数据面与故障定位/00 专栏导览|云网络数据面与故障定位]] 专栏，形成清晰的「控制面契约 vs 数据面定位」分工。

## 从 nova-network 到 Neutron：为什么网络必须独立成控制面抽象

今天我和你分享的主题是：OpenStack Neutron 的控制面架构，重点拆解它的四大核心对象模型、ML2 可插拔驱动框架、以及连接计算与网络的 `Port Binding` 握手契约。

在开始拆解之前，我必须先帮你把本篇和相邻两篇内容的边界彻底划清，避免你在学习或排障时来回绕圈。

本篇聚焦的是控制面抽象与契约——`Network`、`Subnet`、`Port`、`Router` 怎么建模、ML2 插件如何正交解耦、Nova 靠哪些字段和 Neutron 握手挂载网卡、以及 L2/L3/DHCP/Metadata Agent 如何把期望状态落进节点命名空间和网桥骨架；紧接着的下一篇 [[云原生/OpenStack/07 Neutron 进阶——VXLAN、DVR 与安全组|07 Neutron 进阶]] 会深入讲解 VXLAN 封装演进、DVR 分布式路由与安全组/QoS 特性；而真正钻进内核做逐跳报文跟踪、排查 OVS datapath 流表缓存、做 VXLAN/Geneve MTU 分片实验以及诊断 `conntrack`/NAT 超时异常，则完全交给相邻专栏 [[云原生/云网络数据面与故障定位/00 专栏导览|云网络数据面与故障定位]] 去透彻展开。

顺着上一篇 [[云原生/OpenStack/05 实例生命周期与迁移实战|05 实例生命周期与迁移实战]] 留下的伏笔，当一台虚拟机被创建或者迁移到新节点时，Nova 从来不自己决定这张网卡走 VLAN 还是 VXLAN，也从不亲自往网桥里塞流表——这些事全权交给了 Neutron。

不过在 OpenStack 刚起步的那两年里，事情其实并没有这么复杂。早期的 Nova 内置了一个名叫 `nova-network` 的轻量模块，每台计算节点直接跑一个进程，靠 Linux Bridge 和 `iptables` 就能把平面网络和浮动 IP 跑起来。由于没有任何分布式状态同步和额外插件间接层，`nova-network` 简单到极少出毛病，甚至直到今天依然有不少老牌运维偶尔怀念它的朴素。

但随着多租户公有云规模暴涨，`nova-network` 立刻撞上了三堵绕不过去的硬墙。

第一堵墙是租户地址重叠（Overlapping IP）：企业 A 和企业 B 把各自机房的业务迁上云时，都理直气壮地要求保留原有的 `192.168.1.0/24` 网段；可在 `nova-network` 那张全局共享的二层平面里，两个相同的私有地址一发 ARP 就会当场撞车，根本无法支撑 VXLAN 或 GRE 这类叠加隧道。

第二堵墙是发布耦合与扩展僵局：网络能力演进的速度远快于计算管理，如果安全组增强、分布式路由和各类厂商 SDN 控制器都得直接往 Nova 代码里硬塞补丁，那么计算和网络就会互相拖死。

第三堵墙是生态可插拔缺失：商业交换机、DPDK 加速、SR-IOV 硬件直通乃至后来的 OVN 架构，都需要一套独立的网络即服务（NaaS，Network as a Service）API 来承接，而不是绑死在单机 Linux Bridge 上。

于是，OpenStack 在 2012 年的 Essex 孵化期之后、于 Folsom 版本正式发布了独立网络服务 Quantum，随后在 2013 年的 Havana 版本因为与一家同名科技公司的商标冲突更名为 Neutron 沿用至今——不过这段历史在今天依然处处可见，你登上网络节点执行 `ip netns list` 时看到的 `qdhcp-`、`qrouter-` 以及计算节点混合桥上的 `qbr-` 前缀，里面的那个字母 `q` 正是当年 Quantum 留下的胎记。

**Neutron 从诞生第一天起就做了一个极其超前的架构选择：把「用户声明的网络意图」与「底层用什么技术落地转发」彻底拆开。** 这个理念后来几乎原封不动地出现在了 Kubernetes 的 CNI（Container Network Interface）体系里——稳定不变的是控制面对象与契约，不断更替的只是背后跑着 OVS、Linux Bridge、SR-IOV 还是 OVN。

当然，任何抽象都不是免费午餐：Neutron 用高可扩展性和多租户隔离，换来了由 `neutron-server`、消息队列、多种常驻 Agent、多座网桥与成百上千个网络命名空间组成的复杂分布式状态系统；从「绝对不会坏但能力贫瘠」变成「能力强大但可能部分收敛延迟」，这正是架构权衡最真实的模样。

下面这张全景图展示了经典 Neutron（ML2 + OVS 部署）的控制面中心与各类节点 Agent 的协作分工。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    CLIENT["用户 / Nova / 上游编排"] -->|"REST /v2.0 (含 extensions)"| APIW["neutron-server<br/>api_workers（无状态 REST）"]
    APIW --> DB[("MariaDB<br/>networks / subnets / ports / segments")]
    APIW --> ML2["ML2 核心插件<br/>TypeDriver + MechanismDriver"]
    ML2 --> RPCW["neutron-server<br/>rpc_workers（Agent RPC 通信）"]
    RPCW <-->|"AMQP 消息总线"| MQ["RabbitMQ"]

    subgraph CMP["计算节点（每节点一份）"]
        L2A["neutron-openvswitch-agent"]
        OVS["br-int / br-tun / tap"]
        L2A -->|"配置流表与本地 VLAN tag"| OVS
    end

    subgraph NET["网络节点（集中式或 HA）"]
        L3A["neutron-l3-agent"] --> QR["qrouter 命名空间"]
        DHCPA["neutron-dhcp-agent"] --> QD["qdhcp 命名空间 (dnsmasq)"]
        METAA["neutron-metadata-agent"] --> NOVA["nova-metadata-api"]
    end

    MQ <--> L2A
    MQ <--> L3A
    MQ <--> DHCPA
    MQ <--> METAA

    classDef api fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef ctrl fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef store fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef node fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class CLIENT,APIW,ML2,NOVA api
    class RPCW,MQ,L2A,L3A,DHCPA,METAA ctrl
    class DB store
    class OVS,QR,QD node
```

图 1 Neutron（ML2 + OVS）控制面、RPC 工作进程与各节点 Agent 的协作全景

如上图所示，控制面与数据面的物理分界线就画在各个 Agent 身上：`neutron-server` 只负责校验 API 请求、操作 MariaDB 期望状态并通过 RabbitMQ 派发配置意图，它自己从不直接碰任何宿主机网桥；而 L2、L3、DHCP 与 Metadata 四个 Agent 负责守在节点上把期望状态翻译成真实设备，同时周期性（`report_interval`）向 server 汇报心跳和当前能力快照。

在大规模集群里，图中 `neutron-server` 内部的进程池拆分非常关键。除了把用户的 REST 请求（`api_workers`）与节点 Agent 的业务 RPC（`rpc_workers`）隔离开之外，生产环境还会单独配置 `rpc_state_report_workers`，专门用来接住几百上千台计算节点高频上报的 `report_state` 心跳——否则一旦某个业务变更触发 `get_device_details` 的 RPC 风暴，心跳消息就会被堵在后面排长队，控制面瞬间误判整批健康节点 `ovs-agent` 掉线，进而引发全集群 `binding_failed` 雪崩。

```ini
# 控制节点 /etc/neutron/neutron.conf 进程池与心跳阈值关键片段
[DEFAULT]
api_workers = 8
rpc_workers = 8
rpc_state_report_workers = 4
agent_down_time = 75
```

留意上面 `agent_down_time = 75` 这个取值：它必须和节点 Agent 侧的 `report_interval`（默认 `30` 秒）保持至少 `2.5` 倍以上的安全比值，这样即便偶发一两次 RabbitMQ 抖动或 GC 停顿漏掉一个心跳包，控制面也不会立刻把正常节点误摘除。

另外需要留意的是 Neutron 表达能力演进的方式：与 Nova 使用请求头微版本 `X-OpenStack-Nova-API-Version` 不同，Neutron 默认通过 `/v2.0/extensions` 扩展清单来声明当前集群开启了哪些能力。在编写自动化脚本或排查「为什么接口不识别某参数」之前，先跑一眼扩展列表比猜 OpenStack 大版本号靠谱得多：

```bash
$ openstack extension list --network -c Alias -c Name -f table | grep -E "binding|router|security-group|qos|dhcp_agent"
| binding                 | Port Binding                                  |
| port-bindings-extended  | Multiple Port Bindings                        |
| dhcp_agent_scheduler    | DHCP Agent Scheduler                          |
| l3_agent_scheduler      | L3 Agent Scheduler                            |
| qos                     | Quality of Service                            |
| router                  | Neutron L3 Router                             |
| security-group          | security-group                                |
```

看到 `port-bindings-extended` 赫然在列，我们就能确定当前集群支持热迁移前的双端口预绑定；如果它缺席，任何依赖热迁移无缝网络切换的编排逻辑都必须退回老路径。

## 四大核心对象模型：Network、Subnet、Port 与 Router 的契约边界

理清组件位置后，接下来我们来看 Neutron 控制面最核心的四张牌：`Network`、`Subnet`、`Port` 与 `Router`。

如果打个通俗的比方：`Network` 对应一台相互隔离的二层交换机（广播域边界）；`Subnet` 对应挂在这台交换机上的三层 IP 地址规划（CIDR、网关、DHCP 池）；`Router` 对应跨子网转发与南北向 NAT 的虚拟三层路由器；而 `Port` 就是这整张模型里最关键的统一插口。

不过这里要立刻把比方收回来，看清 Neutron 对象模型真正厉害的工程抽象：**在 Neutron 的世界里，几乎所有「接入网络的实体」全都被统一建模成了一个 `Port` 对象。** 不仅虚拟机的虚拟网卡是一个 `Port`，连虚拟路由器的内网子网网关接口、连接外网的外部网关接口、负责应答 DHCP 的 `dnsmasq` 进程身份，乃至每一枚浮动 IP 背后绑定的占位，全都是挂在某个 `Network` 和 `Subnet` 下的 `Port`。

正是因为一切接入点都归口到 `Port`，Neutron 才得以用一个极其关键的字段 `device_owner` 把「这个端口归谁管、删掉它会断什么业务」写得明明白白。

| `device_owner` 取值 | 代表的真实身份 | 与哪类组件关联 | 误删后的直接后果 |
| :--- | :--- | :--- | :--- |
| `compute:nova` | Nova 虚拟机的虚拟网卡 | `nova-compute` / `os-vif` | 对应虚拟机断网或失去绑定 |
| `network:router_interface` | 虚拟路由器的内网网关口 | `l3-agent`（`qrouter` 内网口） | 整个租户子网立刻失去跨网段路由与出网能力 |
| `network:router_gateway` | 虚拟路由器的外网出口 | `l3-agent`（`qrouter` 外网口） | 该路由器下全部租户的 SNAT 与浮动 IP 中断 |
| `network:dhcp` | DHCP 服务预留的身份端口 | `dhcp-agent`（`qdhcp` `dnsmasq`） | 子网内新创建或续租的实例拿不到 IP |
| `network:floatingip` | 浮动 IP 的承载占位端口 | `l3-agent`（1:1 DNAT/SNAT） | 对应公网浮动 IP 映射失效 |
| `network:distributed` | DVR 分布式路由计算节点本地接口 | 各计算节点 `l3-agent` | DVR 节点本地三层转发中断 |
| `baremetal:none` | Ironic 裸机节点物理端口 | Ironic / 交换机驱动 | 裸机网络配置脱节 |

这张表简直是线上清理「僵尸端口」的保命符。很多人看到一个端口 `device_id` 长得陌生或者处于无人认领状态就想顺手 `openstack port delete`，却没想到它挂着 `network:router_interface`，一回车就把生产子网的默认网关拆掉了——因此任何清理脚本的第一行判断逻辑，都必须是按 `device_owner` 显式白名单过滤。

为了看清 `Network`、`Subnet` 和 `Port` 之间的外键引用链，我们不妨在终端里依次拉出这三个对象的真实 YAML 快照：

```yaml
$ openstack network show f1e2d3c4-5555-6666-7777-888899990000 -f yaml
id: f1e2d3c4-5555-6666-7777-888899990000
mtu: 8950
name: tenant-app-net
port_security_enabled: true
provider:network_type: vxlan
provider:segmentation_id: 1000
router:external: false
shared: false
status: ACTIVE
subnets:
- a2b3c4d5-1111-2222-3333-444455556666
```

上面这段 `Network` 对象最值得盯紧的是两行属性：一个是 `provider:network_type: vxlan` 与 `provider:segmentation_id: 1000`，这说明它是基于 VXLAN 号段池分配的叠加网络，物理交换机完全不感知 `1000` 这个号；另一个是 `mtu: 8950`，它正是由底层 `path_mtu = 9000` 自动扣掉 `50` 字节 VXLAN 封装头计算出来的。

接着往下看挂在这张网下的 `Subnet` 定义：

```yaml
$ openstack subnet show a2b3c4d5-1111-2222-3333-444455556666 -f yaml
allocation_pools:
- end: 10.10.20.250
  start: 10.10.20.10
cidr: 10.10.20.0/24
dns_nameservers:
- 10.18.0.2
enable_dhcp: true
gateway_ip: 10.10.20.1
host_routes: []
id: a2b3c4d5-1111-2222-3333-444455556666
network_id: f1e2d3c4-5555-6666-7777-888899990000
```

注意看 `allocation_pools` 刻意把 `.2`–`.9` 和 `.251`–`.254` 留了出来，这是线上为静态 VIP、物理网关预留地址的标准做法；如果你不需要三层路由器转发，还可以显式传入 `--no-gateway` 把 `gateway_ip` 置空，避免 DHCP 往客户机下发一条指错方向的默认路由。而在多租户需要统一分配不重叠地址段时，Neutron 还提供了 `SubnetPool` 与 `Address Scope` 两个控制面对象来防止人工划分 CIDR 撞车。

最后来看挂在叶子节点上的 `Port` 快照，它是整张对象关系网里字段最密集、也是排查 Nova 与 Neutron 交互的核心证据：

```yaml
$ openstack port show 3c91a2e4-7b10-4f55-9d88-1234567890ab -f yaml
admin_state_up: true
allowed_address_pairs: []
binding_host_id: compute-01
binding_profile: {}
binding_vif_details:
  bridge_name: br-int
  connectivity: l2
  datapath_type: system
  ovs_hybrid_plug: true
  port_filter: true
binding_vif_type: ovs
binding_vnic_type: normal
device_id: 8d1f4c09-6e2b-4d77-9a10-2b3c4d5e6f70
device_owner: compute:nova
fixed_ips:
- ip_address: 10.10.20.15
  subnet_id: a2b3c4d5-1111-2222-3333-444455556666
id: 3c91a2e4-7b10-4f55-9d88-1234567890ab
mac_address: fa:16:3e:8b:42:19
network_id: f1e2d3c4-5555-6666-7777-888899990000
port_security_enabled: true
security_groups:
- 778899aa-bbcc-ddee-ff00-112233445566
status: ACTIVE
```

把这段 YAML 分成三组来看，控制面的设计意图一目了然：中间的 `device_id`、`device_owner`、`fixed_ips` 和 `mac_address` 回答了「我是谁、连在哪个子网、属于哪台虚机」；`port_security_enabled`、`allowed_address_pairs` 与 `security_groups` 管的是安全与防欺骗边界（如果你要在两台虚拟机之间用 `keepalived` 漂移一个虚拟 VIP，默认防 IP 欺骗规则会直接把 VIP 发出的包扔掉，必须显式把这个 VIP 填进 `allowed_address_pairs`，而直接把 `port_security_enabled` 设成 `false` 虽然图省事，却等于同时拆掉了该端口的安全组与源 MAC/IP 校验）；至于顶部那五条以 `binding_` 开头的字段，正是我们稍后第四节要重点解剖的 Nova–Neutron 握手契约。

同样需要看清安全组（Security Group）在控制面模型里的两条反直觉语义：第一，它是白名单制、没有规则优先级数字，所有挂在端口上的规则取并集，默认拒绝全部入向流量、放行全部出向流量；第二，新建项目的 `default` 安全组里默认带有一条指向自身的 `remote_group_id` 规则，这意味着「挂在同一个 `default` 安全组里的两台虚拟机彼此能互通，但从外部或另一个安全组连进来会被全部拦截」——理解这条语义能省掉很多刚上手时的无效抓包。

在创建 `Network` 时，还需要分清两条在生产规划中截然不同的网络路线：租户网络（Tenant Network）与外部/供应者网络（Provider Network）。租户网络由业务自助创建、靠 VXLAN 或 Geneve 隧道隔离，地址随便重叠，运维免改物理交换机；Provider 网络则由管理员显式声明 `--provider-network-type`（如 `vlan` 或 `flat`）、`--provider-physical-network` 与段号（如 VLAN ID），直接映射机房物理网络，适合对外暴露浮动 IP 池、裸机业务或对延迟极度敏感不想背负隧道开销的场景。

至于 `Router`（含 `external_gateway_info` 里的 `enable_snat` 开关、`distributed` 分布式路由标志与 `ha` VRRP 冗余标志），它在控制面里把租户的 `network:router_interface` 与外部网络的 `network:router_gateway` 绑在一起；固定 IP（Fixed IP）写死在虚拟机 `Port` 里用于东西向互访，而浮动 IP（Floating IP）则在控制面建立一条指向目标内部 `Port` 的 `1:1` 映射对象，实际 NAT 转译交由 `l3-agent` 落在 `qrouter` 里执行。至于 NAT 连接跟踪表溢出、规则错乱或抓包验证，记得移步 [[云原生/云网络数据面与故障定位/04 安全组、conntrack、NAT 与连接异常|04 安全组、conntrack、NAT 与连接异常]]。

## ML2 插件框架：TypeDriver 与 MechanismDriver 的正交分解

在 Neutron 发展的头一年（Folsom/Grizzly 时期），它的插件架构其实栽过一个很大的跟头。

当时社区把每一种网络实现都做成了一套大而全的单体 Core Plugin：如果你选了 OVS 单体插件，你就只能跑 OVS；如果你想在同一个集群里同时让普通业务走 OVS、老旧物理机走 Linux Bridge、或者高性能网卡走厂商 SR-IOV 硬件交换，代码库根本容不下两个单体 Core Plugin 并存，而且每增加一种新隧道类型（比如 VXLAN 或 Geneve），所有插件都得把「段号分配、库表校验」的重复代码再抄一遍。

换句话说，假设有 `M` 种网络类型（flat、VLAN、VXLAN、GRE、Geneve）和 `N` 种底层实现机制（OVS、Linux Bridge、SR-IOV、OVN、厂商 SDN），单体插件模型面对的是 `M × N` 的组合爆炸。

到了 2013 年的 Havana 版本，Neutron 社区推出了彻底奠定现代格局的 ML2（Modular Layer 2，模块化二层）插件框架。ML2 做的核心动作极其干净——**正交分解：把「这张网络是什么类型」交给 `TypeDriver`，把「这张网络用什么设备和机制去落地」交给 `MechanismDriver`，从而把 `M × N` 的组合爆炸压成 `M + N`。**

具体来说，`TypeDriver` 负责两件事：管理并校验网络类型属性（比如 `provider:network_type`、`provider:segmentation_id`），以及在 MariaDB 里维护专属号段资源池（如 `ml2_vlan_allocations` 表里的 VLAN ID 池、`ml2_vxlan_allocations` 表里的 VNI 号段池、`ml2_geneve_allocations` 与 `ml2_flat_allocations` 表）。创建网络时它取号占坑并写入 `networksegments` 表，删除网络时它收回号段；需要警惕的是，如果同一张物理二层网里的两套独立 OpenStack 集群错误配置了重叠的 `vni_ranges`，API 创建网络时并不会报错，结果会在数据面发生两个租户流量互相串台的灾难。

而 `MechanismDriver` 则负责承接网络、子网与端口的生命周期回调，把控制面对象同步给具体的节点 Agent、硬件交换机控制器或 OVN 数据库——不仅如此，多个 `MechanismDriver` 还可以同时启用、按配置顺序链式协同，比如 `openvswitch` 负责下发普通端口、`sriovnicswitch` 负责直通 VF、`l2population` 则负责提前把远端节点 ARP/MAC 信息推给各节点避免广播泛洪。更进一步，在大型叶脊（Leaf-Spine）数据中心里，ML2 还支持分层端口绑定（HPB，Hierarchical Port Binding），让两个驱动按层级先后接力记录进 `ml2_port_binding_levels` 表：上层驱动先绑定全局 VXLAN 段，再动态派生一个局部 VLAN 段交给下层物理交换机驱动去配 ToR 端口。

为了把 ML2 这套正交架构与它背后最关键的两阶段事务钩子讲透，我把 `TypeDriver`、`MechanismDriver` 和 `precommit` / `postcommit` 的边界画成了下面这张图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    API["neutron-server<br/>ML2 Plugin 收到请求"] --> TX{"1. 开启 MariaDB 事务"}
    TX --> TD["TypeDriver<br/>allocate_tenant_segment<br/>(分配 VLAN ID / VNI)"]
    TD --> PRE["MechanismDriver.<br/>*_precommit()<br/>(事务内校验/写扩展表<br/>严禁做 RPC/HTTP I/O)"]
    PRE -->|"抛异常则原子回滚"| RB["DB 事务回滚<br/>释放号段"]
    PRE -->|"成功"| COMMIT["2. COMMIT 提交数据库"]
    COMMIT --> POST["MechanismDriver.<br/>*_postcommit()<br/>(安全调用 MQ RPC / SDN API)"]
    POST -.->|"调用失败需靠幂等/重试<br/>DB 记录已落库"| AGENT["ovs-agent / sriov-agent<br/>/ 外部 SDN 控制器"]

    classDef api fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef gate fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef tx fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef risk fill:#44475a,stroke:#ff79c6,color:#f8f8f2

    class API,TD,AGENT api
    class TX,COMMIT gate
    class PRE,POST tx
    class RB risk
```

图 2 ML2 插件中 `TypeDriver`、`MechanismDriver` 与 `precommit`/`postcommit` 事务边界

如上图所示，写过 Neutron 驱动源码（接口定义在 `neutron_lib/plugins/ml2/api.py`，调度逻辑位于 `neutron/plugins/ml2/plugin.py` 与 `managers.py`）的工程师都深知 `precommit` 和 `postcommit` 之间那道铁律。

在 `create_port_precommit`、`update_port_precommit` 这类 `precommit` 钩子里，代码正处于 MariaDB 事务锁里面，你只允许做极快的参数校验或同库扩展表写入，一旦某一个驱动抛异常，整个端口创建与号段分配就会原子回滚；**绝对禁止在 `precommit` 里发起 RabbitMQ RPC 或外部 SDN HTTP 调用，因为慢网络会把数据库行锁死死拖住，直接引发全集群 Galera 事务等待与连接池雪崩。**

相反，`postcommit` 发生在数据库已经 `COMMIT` 之后，此时可以放心发异步通知或调外部 REST，但代价是 DB 行已经存在——假如 `postcommit` 发通知时碰上 RabbitMQ 瞬断或 SDN 控制器重启，数据库里明明已经躺着这条 `Port` 记录，节点 Agent 却压根没收到消息，这就是为什么所有成熟的 `MechanismDriver` 与 `ovs-agent` 都必须配备周期性全量同步或后台对账补偿机制，而不是指望回滚事务。

此外，ML2 还提供了一类 `ExtensionDriver`（如 `port_security`、`qos`、`dns_domain_ports`），负责往核心对象上挂载额外校验与扩展属性。下面是一份典型生产环境里的 `ml2_conf.ini` 配置片段：

```ini
[ml2]
type_drivers = flat,vlan,vxlan
tenant_network_types = vxlan
mechanism_drivers = openvswitch,l2population,sriovnicswitch
extension_drivers = port_security,qos
path_mtu = 9000

[ml2_type_vlan]
network_vlan_ranges = physnet1:100:200,physnet-ext

[ml2_type_vxlan]
vni_ranges = 1001:5000

[securitygroup]
firewall_driver = openvswitch
```

读懂这段配置时请重点留意四处细节：第一，`tenant_network_types = vxlan` 是个有序列表，普通租户不指定参数直接新建网络时，ML2 会从左往右挑第一个尚有空余号段的类型；第二，`vlan` 和 `flat` 留给管理员建 Provider 网络或外部网络（如 `physnet-ext`）；第三，`path_mtu = 9000` 声明底层物理承载网的巨型帧能力，Neutron 会据此自动替 VXLAN 网络减掉 `50` 字节封装头后把 `mtu = 8950` 写进端口与 DHCP 下发给实例；第四，`firewall_driver = openvswitch` 代表现代部署里直接由 OVS 原生流表实现有状态安全组，传统为了挂载 `iptables` 而在 `tap` 与 `br-int` 之间多插一座 Linux 网桥 `qbr` 的混合模式正逐步退出历史舞台。

为了让你直观感受一个 `MechanismDriver` 在代码里到底干什么，我摘取并简化了一段接近 `neutron_lib` 规范的 Python 接口骨架：

```python
class ExampleMechanismDriver(api.MechanismDriver):
    def create_port_precommit(self, context):
        # 位于 DB 事务内：只做轻量校验与同事务记录，严禁网络 I/O
        port = context.current
        if port.get("binding:vnic_type") not in self.supported_vnic_types:
            return

    def create_port_postcommit(self, context):
        # 位于 DB 提交后：可安全通知节点 Agent 或外部控制器，需保证幂等
        self.notifier.port_update(context._plugin_context, context.current)

    def bind_port(self, context):
        # 协商 Port Binding：匹配目标主机 agent 配置并写入 vif_type/vif_details
        for segment in context.segments_to_bind:
            if segment["network_type"] in ("vxlan", "vlan"):
                context.set_binding(
                    segment["id"],
                    portbindings.VIF_TYPE_OVS,
                    {"port_filter": True, "ovs_hybrid_plug": False},
                    status=const.PORT_STATUS_DOWN,
                )
                return
```

这段不到二十行的伪代码骨架，其实就是 ML2 扩展机制的全部核心：上层 API 不关心 OVS、SR-IOV 还是商业 SDN 控制器，它只管在事务前后按序回调 `precommit` 和 `postcommit`，并在主机确定时轮询每个注册好的 `MechanismDriver` 的 `bind_port()`——谁能接得住这个 `host` 和这个 `segment`，谁就调用 `context.set_binding()` 签字画押完成绑定。

为了让你在排查「端口创建慢、数据库锁等待、或者 API 返回了 201 节点却没反应」时能一眼定位到卡在哪个环节，我们顺着真实 `neutron-server` 的调用栈，把 `POST /v2.0/ports` 从 HTTP 入口一直跟到 RabbitMQ 异步通知的完整解耦链拆解一遍。

第一步发生在 `neutron-server` 的 `api_workers` 进程里：WSGI 服务经 Keystone `auth_token` 中间件验票、RBAC `policy` 鉴权和参数规范化校验后，把请求交给 `Ml2Plugin.create_port()`（位于 `neutron/plugins/ml2/plugin.py`）。

第二步立刻进入数据库临界区，代码通过 `with db_api.CONTEXT_WRITER.using(context):` 开启一条 SQLAlchemy / MariaDB 事务。在事务内部，`Ml2Plugin` 会按严格顺序干完四件事：先调用父类 `create_port_db()` 写入 `ports` 核心表并通过 IPAM 插件从子网地址池分配固定 IP 写入 `ipallocations`；若请求带了 `binding:host_id`，则尝试解析 `ml2_port_bindings` 并通过 `TypeDriver` 校验 `ml2_network_segments` 与号段归属；接着调用 `ExtensionManager.process_create_port()` 写入 `portsecuritybindings`、`qos_port_policy_bindings` 等扩展子表；最后把创建前后的完整对象快照打包成 `PortContext`，交给 `MechanismManager.create_port_precommit(mech_context)` 按 `mechanism_drivers` 列表顺序逐个执行。

这里藏着一条在多主 MariaDB Galera 集群里极容易把人看懵的反直觉陷阱：`create_port()` 外层通常套着 `@db_api.retry_if_session_inactive()` 重试装饰器。当并发创建上百台虚拟机同时抢占同一张子网的 IP 或同一张网络的 `ml2_vxlan_allocations` 段号时，Galera 写集认证冲突很容易抛出 `DBDeadlock` 或 `RetryRequest`；此时 SQLAlchemy 会回滚当前事务并从头重放整段创建逻辑——也就是说，**你在 `precommit` 里写过的任何代码都有可能在一次请求里被执行两次甚至三次**。如果某个定制驱动不小心在 `precommit` 里往外部系统发了非幂等请求（比如扣减外部配额或写远端交换机配置），一次并发重试就能制造出幽灵资源泄漏。

第三步是 `COMMIT` 与事务解耦点：只有当所有 `ExtensionDriver` 与 `MechanismDriver` 的 `precommit` 钩子全部正常返回后，`CONTEXT_WRITER` 退出上下文管理器并真正向 MariaDB 发出 `COMMIT`（在 Galera 集群中还会等待集群多数节点完成 wsrep 同步复制验证）。一旦 `COMMIT` 成功，数据库行锁立刻释放，后续慢操作再也不会拖住数据库事务槽位。

第四步才轮到 `MechanismManager.create_port_postcommit(mech_context)` 登场。由于此刻事务已经落盘，如果某个 `MechanismDriver` 在 `postcommit` 里调用 RabbitMQ RPC 或外部 SDN HTTP 接口失败并抛出异常，`Ml2Plugin` 无法靠「回滚事务」来撤销，它只能在异常处理分支里主动补发一次补偿删除（例如对新建端口调用 `delete_port()`，或者在 `update_port` 场景里把异常抛给上游并依赖状态对账）。

以我们最熟悉的 `openvswitch` 驱动（继承自 `SimpleAgentMechanismDriverBase`）为例，它的 `postcommit` 动作轻快得出奇：根本不会阻塞等待远端计算节点把 OpenFlow 流表真正装进内核，而是通过 `AgentNotifierApi` 向 RabbitMQ 的 `q-agent-notifier-port-update_fanout` 或对应主机的定向队列投递一条异步 `port_update` 消息（里面只携带极简的 `port_id`、`network_id` 等摘要，而非全量规则），只要 AMQP Broker 确认收下这条通知，`neutron-server` 就立刻向客户端返回 HTTP `201 Created`。

看到这里，整个控制面的异步解耦哲学就已经完全透明了：`neutron-server` 用 `COMMIT + MQ 投递` 换取了极高的 API 并发吞吐和数据库低锁时长，代价是「HTTP 201 返回」只代表期望状态已经落库并已发出通知，绝对不代表节点上的 `ovs-agent` 已经配好网卡和流表。

那么问题紧接着就来了：假如在 `postcommit` 发出通知那一秒，RabbitMQ 恰好发生瞬时网络抖动丢了一条消息，或者某台计算节点上的 `ovs-agent` 当时正在重启漏掉了通知，数据库里 `ports` 表明明已经更新了，数据面岂不是永远滞后了？

Neutron 对付「异步解耦必然伴随偶发丢失」的兜底手段是三层对账机制。第一层是对象级 `revision_number`（单调递增修订号）：每次 `port` 或安全组发生变化，`neutron-server` 都会在事务里把对应行的 `revision_number` 加一，`ovs-agent` 在处理通知和定期上报时都携带版本号，避免旧消息覆盖新状态；第二层是 `ovs-agent` 内部的 `rpc_loop` 增量重拉，Agent 只要感知到 `br-int` 上出现了新 `tap` 接口（哪怕根本没收到 `port_update` 通知），都会主动经 `rpc_workers` 发起 `get_devices_details_list_and_failed_devices` 把最新端口契约拉回来；第三层则是出错后的 `fullsync` 全量对账——当 Agent 与 RabbitMQ 断连重连或者某批设备处理异常时，它会把 `self.fullsync = True` 置位，下一轮循环一口气把本节点全部端口和流表重新校对刷齐。

我们在日常排查「ML2 驱动报 500、并发建端口卡顿、或者更新了端口属性却迟迟没生效」时，可以直接用几条只读 SQL 对照日志一眼分清问题出在事务内还是异步通知外：

```sql
-- 对照核验端口主表修订号、当前绑定状态与分段归属（仅只读排查）
mysql> SELECT left(p.id, 8) AS port_id, p.status, p.revision_number,
    ->        pb.host, pb.vif_type, pb.vnic_type, ns.network_type, ns.segmentation_id
    -> FROM neutron.ports p
    -> JOIN neutron.ml2_port_bindings pb ON p.id = pb.port_id
    -> LEFT JOIN neutron.ml2_network_segments ns ON p.network_id = ns.network_id
    -> WHERE p.device_owner = 'compute:nova' LIMIT 5;
+----------+--------+-----------------+------------+----------+-----------+--------------+-----------------+
| port_id  | status | revision_number | host       | vif_type | vnic_type | network_type | segmentation_id |
+----------+--------+-----------------+------------+----------+-----------+--------------+-----------------+
| 3c91a2e4 | ACTIVE |               6 | compute-01 | ovs      | normal    | vxlan        |            1000 |
| 9a10b2c3 | DOWN   |               3 | compute-02 | ovs      | normal    | vxlan        |            1000 |
+----------+--------+-----------------+------------+----------+-----------+--------------+-----------------+
```

对照上面的输出，如果端口根本没出现在 `neutron.ports` 里，同时 `neutron-server.log` 里满屏 `precommit` 报错或 `DBDeadlock` 重试耗尽，那问题百分百锁死在数据库事务内（常见于并发抢号段冲突或 `ExtensionDriver` 校验失败）；反过来，如果 `ports` 行已经存在且 `revision_number` 已经跳到了 `6`，节点上的流量却还是旧行为，那故障一定落在 `postcommit` 之后的 RabbitMQ 投递、`rpc_workers` 排队或者 `ovs-agent` 的 `rpc_loop` 消化慢上。

在大规模 VXLAN 集群里，刚才提到的异步解耦链还多出一位非常关键的协作角色——`l2population`（`mech_l2pop`）驱动。假如没有它，一台虚拟机想跨宿主机给未知目标 IP 发 ARP 请求时，源节点的 `br-tun` 只能把广播包复制并泛洪给集群里每一台跑着相同 VNI 网络的计算节点；上千台节点时，这种泛洪流量会迅速吃光管理网和隧道网。启用 `l2population` 之后，每当某个端口绑定完成并转为 `ACTIVE`，`l2population` 会在 `update_port_postcommit` 里收集该端口的 MAC、IP 与所属计算节点的隧道端 IP（VTEP），整理成 `fdb_entries` 字典经 RabbitMQ 定向推送到其他相关节点的 `ovs-agent`，由各节点预先把远端转发表项和可选的本地 ARP Responder 流表写进 `br-tun`。

不过 `l2population` 也放大了对异步通知可靠性的敏感度：如果某条 `remove_fdb_entries` 消息在热迁移收尾或批量删机时丢失，部分远端计算节点的 `br-tun` 上就会留下一条指向旧宿主 VTEP 的陈旧转发表项，现象正是「其他节点访问这台虚机都正常，偏偏某一台老宿主机上的邻居访问它一直丢包」。理解了这条 `postcommit` 异步推送链，下次遇到这种局部单向不通，你一眼就能想到去对比该节点 `ovs-ofctl dump-flows br-tun` 里的 VTEP 出口是否已经落后于 MariaDB 的 `ml2_port_bindings.host`。

## Port Binding 契约：Nova 与 Neutron 究竟靠哪些字段握手

理解了 ML2 的 `bind_port()` 接口，我们终于触及了本篇最硬核、也是排障时最值钱的核心机制：Port Binding（端口绑定）契约。

试想一个非常实际的问题：`nova-compute` 进程只懂怎么调用 libvirt 生成 XML 启动虚拟机，它压根不想在自己代码里写满 `if ovs ... elif linuxbridge ... elif sriov ... elif ovn ...`；反过来，Neutron 根本不懂也不该管 libvirt XML 长什么样。那么，当一台虚拟机准备落地到 `compute-01` 时，Nova 和 Neutron 究竟靠什么协议把这张虚拟网卡的接入方式谈拢呢？

答案就是我们在第二节 `openstack port show` YAML 里已经见过的那五个 `binding:` 字段：

- `binding:host_id`：由 Nova 写入，告诉 Neutron「这台虚拟机被调度到了哪台计算节点（例如 `compute-01`）」。
- `binding:vnic_type`：代表请求方的接入形态偏好，常见取值包括 `normal`（常规软交换虚拟网卡）、`direct`（SR-IOV VF 硬件直通）、`macvtap` 或 `baremetal`。
- `binding:vif_type`：由被选中的 Neutron `MechanismDriver` 在 `bind_port()` 时回写，明确告诉 Nova 的 `os-vif` 库到底该用哪一种本地插线方式（如 `ovs`、`bridge`、`hw_veb`、`vhostuser`；如果所有驱动都接不住，这里会变成刺眼的 `binding_failed`）。
- `binding:vif_details`：一组 JSON 握手参数（如 `bridge_name: br-int`、`port_filter: true`、`ovs_hybrid_plug: false`），直接决定了 `os-vif` 是直接把 `tap` 插进 `br-int`，还是中间多垫一座 `qbr` 网桥。
- `binding:profile`：额外的底层提示字典，典型用法是 SR-IOV 直通时 Nova 把分配到的物理 PCI 地址（如 `pci_slot: "0000:3b:02.1"`、`pci_vendor_info: "8086:154c"` 与 `physical_network: "physnet1"`）填在这里交给 `sriov-agent` 去配置硬件 VF 的 VLAN 和 MAC。

不过，`neutron-server` 怎么知道 `compute-01` 这台宿主机到底能不能接住这个端口呢？

它靠的是检查目标节点 `ovs-agent` 周期上报并存进数据库的 `configurations` 字典。你可以用下面一条命令直接把某个节点上 Agent 报上来的能力清单扒出来看：

```yaml
$ openstack network agent show <ovs-agent-uuid> -c alive -c admin_state_up -c configurations -f yaml
admin_state_up: true
alive: true
configurations:
  bridge_mappings:
    physnet1: br-provider
  datapath_type: system
  enable_distributed_routing: false
  extensions:
  - qos
  l2_population: true
  tunnel_types:
  - vxlan
```

而在 `neutron/plugins/ml2/drivers/mech_agent.py` 里的 `SimpleAgentMechanismDriverBase` 中，绑定逻辑其实就是一次再朴素不过的条件比对：`agent['alive']` 必须为真、`admin_state_up` 必须为真、`vnic_type` 必须在驱动支持列表内，且如果网络类型是 `vxlan`，`tunnel_types` 必须含 `vxlan`；如果网络类型是 `vlan` 或 `flat`，`bridge_mappings` 里必须能查到 `segment['physical_network']` 对应的网桥名（比如 `physnet1 -> br-provider`）。只要任何一条没对上，这一轮绑定就返回失败，轮完所有驱动都没人认领，数据库就会写下 `binding_failed`。

**把这张 `configurations` 清单印在脑海里，下次遇上 `binding_failed` 你就再也不用盲目重启 `nova-compute` 了，直接比对 `network.provider:physical_network` 和目标节点 `bridge_mappings` 就能秒破案。**

下面这张时序图完整还原了一台虚拟机创建时，Nova、`os-vif`、Neutron ML2 以及 `ovs-agent` 之间如何靠这五个字段完成接力握手——请特别盯紧最后两步的 `network-vif-plugged` 异步回调机制。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant CMP as nova-compute / os-vif
    participant NAPI as neutron-server (ML2)
    participant DB as Neutron DB
    participant L2A as ovs-agent (compute-01)
    participant Q as libvirt / QEMU

    CMP->>NAPI: "1. POST /v2.0/ports (若未预建端口)"
    CMP->>NAPI: "2. PUT /v2.0/ports/{id} 写入 binding:host_id=compute-01"
    NAPI->>DB: "查询 compute-01 上活跃的 agent configurations"
    NAPI->>NAPI: "3. 依次调用 MechanismDriver.bind_port()"
    NAPI-->>CMP: "4. 返回 vif_type=ovs 与 vif_details JSON"
    CMP->>CMP: "5. os-vif 按 vif_details 创建 tap (及可选 qbr) 挂入 br-int"
    L2A->>L2A: "6. 感知新增 tap，配置本地 VLAN tag 与 OpenFlow 流表"
    L2A->>NAPI: "7. RPC update_device_up (端口转为 ACTIVE)"
    NAPI->>CMP: "8. 回调 Nova server-external-events: network-vif-plugged"
    CMP->>Q: "9. 解除等待，正式拉起/恢复虚拟机 CPU"
```

图 3 Nova、`os-vif`、Neutron ML2 与 `ovs-agent` 的 `Port Binding` 完整握手与异步回调时序

上面第 8 步的 `network-vif-plugged` 回调，是解决一个经典竞态故障的关键设计。

在早年的 OpenStack 里，`nova-compute` 刚让 `os-vif` 创建完 `tap` 设备就立刻启动虚拟机，结果客户机内核刚开机 1 秒钟发出的 `DHCPDISCOVER` 广播撞上了还没来得及给这个 `tap` 打完本地 VLAN tag 和流表的 `ovs-agent`，广播包当场被丢掉，导致大量虚拟机开机拿不到 IP。于是 Nova 引入了 `vif_plugging_is_fatal = True` 与 `vif_plugging_timeout = 300`（默认 `300` 秒）：`nova-compute` 先暂停在启动门禁前，等 `ovs-agent` 确认流表与端口完全落位并通知 `neutron-server` 把端口改为 `ACTIVE` 后，由 `neutron-server` 主动调用 Nova 的 `/v2.1/os-server-external-events` 接口发出 `network-vif-plugged` 事件，Nova 这才放行启动虚拟机。

线上排查 `Timeout waiting for vif plugging callback` 时，还有一处极其隐蔽的配置盲区：**哪怕 `openstack port show` 已经显示 `status: ACTIVE`、`ovs-agent` 也完全 `Alive`，回调依然可能失败**——原因往往藏在控制节点 `/etc/neutron/neutron.conf` 的 `[nova]` 认证段里（如 `auth_url` 写错、服务账号密码过期或 `region_name` 不匹配），导致 `neutron-server` 根本没法把那条 `network-vif-plugged` 通知成功送达 `nova-api`，此时去 `neutron-server.log` 里搜 `server-external-events` 或 `401` 一眼就能抓到现场。

不过在真实集群里，导致 `vif_plugging_timeout`（默认 `300` 秒）超时报错的根因远不止认证错配这一条。要想把这场看似「同步死锁」的故障在五分钟内拆干净，我们得先看清 `nova-compute` 在这一刻究竟是怎么「把自己卡住」的。

在 Nova 源码（`nova/virt/libvirt/driver.py` 与 `nova/compute/manager.py`）里，`nova-compute` 依赖 `eventlet` 协程库以及 `InstanceEvents` 等待表来接住外部回调：在真正调用 `os-vif` 创建并挂载 `tap` 设备之前，`nova-compute` 会先在内存字典里注册一张等待票据 `('network-vif-plugged', port_id)`（对应 `prepare_for_instance_event`），随后执行插线动作，并立即进入 `wait_for_instance_events(timeout=vif_plugging_timeout)` 挂起等待。

为什么运维同学常常把它体感成「死锁」呢？因为此时这台实例往往正被 `@utils.synchronized(instance.uuid)` 实例级同步锁罩着，在 `nova-compute` 死等那 `300` 秒期间，无论是用户着急点删除、管理员尝试硬重启，还是重复触发的迁移任务，全都会卡在锁队列外面动弹不得；直到 `300` 秒走完抛出 `VirtualInterfaceCreateException`——如果配置了 `vif_plugging_is_fatal = True`（生产推荐默认），整台虚拟机直接回滚进 `ERROR`；如果设为 `False`，Nova 会硬着头皮记一条 warning 强行拉起虚拟机，结果往往就是「状态变成 `ACTIVE` 了，但客户机早期发出的 DHCP 请求因为流表还没落位被无声丢掉，业务开机没网」。

下面我把从 `tap` 上线到 `nova-compute` 解除等待之间的六跳接力链全部摆出来，排障时只要按顺序逐跳核对，没有哪一次超时能藏得住：

| 接力跳数 | 负责交接的两端 | 正常完成的观测证据 | 断裂后的常见真实根因 |
| :--- | :--- | :--- | :--- |
| 第 1 跳 | `os-vif` → 本机 OVSDB | `ovs-vsctl list Interface <tap>` 存在且 `external_ids` 含准确 `iface-id` | `ovsdb-server` 拥塞、`qbr`/`tap` 创建报错、SELinux/AppArmor 或权限异常 |
| 第 2 跳 | OVSDB → `ovs-agent` | `ovs-agent` 日志出现 `Added port` 并分配有效 `ofport` 与本地 VLAN tag | `ovs-agent` 的 `rpc_loop` 被上千条安全组/大量端口变化拖慢、`ofport=-1` 报错、陷入连续 `fullsync` |
| 第 3 跳 | `ovs-agent` → MQ → `rpc_workers` | `update_device_up` RPC 成功返回无超时 | RabbitMQ 队列堆积、`rpc_response_timeout` 超时、`rpc_workers` 不足或消息节点失联 |
| 第 4 跳 | `neutron-server` → MariaDB | `openstack port show` 状态翻转为 `ACTIVE` 且 `binding:host_id` 吻合 | 数据库写锁等待、`binding:host_id` 已被并发迁移改写到别的宿主 |
| 第 5 跳 | `neutron-server` → `nova-api` | `neutron-server.log` 记录调用 `/os-server-external-events` 返回 `200` 或 `207` | `[nova]` 段配置错配（`401/403/404`）、`endpoint_type` 误指不可达地址、VIP 防火墙阻断 |
| 第 6 跳 | `nova-api` → MQ → `nova-compute` | 计算节点日志命中 `Received event network-vif-plugged` 并解锁继续启动 | 回调早到/晚到竞态，或实例刚迁移切走导致事件投递到了错误的宿主机 |

这张六跳清单里最反直觉、也最容易让人白查两小时的，是第 5 跳的 `207 Multi-Status` 与第 6 跳的「事件早到/错投」竞态。

首先看第 5 跳：OpenStack Nova 接收 `POST /v2.1/os-server-external-events` 批量事件时，哪怕其中某个事件的实例找不到或当前没在等它，HTTP 状态码返回的往往还是 `207 Multi-Status`，你必须点开响应 JSON 体里单个事件的 `code` 字段（`200` 代表已投递、`404` 代表实例不在或事件无人认领、`422` 代表无法投递）才能知道到底成没成。

再看第 6 跳的竞态现场：在 `nova-compute` 日志里，如果你搜到 `Event arrived for instance ... no longer waiting` 或者 `External instance event ... arrived before prepare`，就说明通知其实早就走完了前五跳，只不过因为它抵达 `nova-compute` 时等待窗口还没建好或者已经超时关闭，或者在冷/热迁移切换 `instance.host` 的那一瞬被错误投递给了旧节点，结果活生生在最后一厘米蒸发掉了。

下面这组定位命令可以直接帮你按「计算节点 → 控制节点 → API 响应」顺序在两分钟内锁定断点：

```bash
# 1. 计算节点：核验 tap 是否写入正确 iface-id 且 OVS 成功分配了正整数 ofport（-1 表示异常）
$ ovs-vsctl --columns=name,ofport,external_ids,error list Interface tap3c91a2e4-7b
name                : "tap3c91a2e4-7b"
ofport              : 14
external_ids        : {attached-mac="fa:16:3e:8b:42:19", iface-id="3c91a2e4-7b10-4f55-9d88-1234567890ab", iface-status=active}
error               : []

# 2. 计算节点：同时查 nova-compute 的事件接收/超时与 ovs-agent 的轮询耗时
$ grep -E "network-vif-plugged|Timeout waiting|Event arrived|VirtualInterfaceCreateException" /var/log/nova/nova-compute.log | tail -n 10
$ grep -E "rpc_loop|Loop iteration exceeded|update_device_up|Failed reporting state" /var/log/neutron/openvswitch-agent.log | tail -n 10

# 3. 控制节点：查 neutron-server 向 nova-api 发外部事件的真实响应状态
$ grep -E "os-server-external-events|Failed to notify nova|nova_notifier" /var/log/neutron/neutron-server.log | tail -n 10
```

上面第一条命令里的 `ofport: 14` 与 `error: []` 一旦通过，就瞬间排除了第 1 跳故障；接着如果 `ovs-agent` 日志里反复出现 `Loop iteration exceeded interval`，说明并不是死锁，而是单机并发启动虚拟机太多、OVS Agent 每轮流表下发耗时已经飙到几十秒甚至几分钟，正在队列里挨个消化。

到了这一步，正确的治理动作绝对不是盲目把 `vif_plugging_timeout` 从 `300` 秒改大到 `1200` 秒掩盖症状（那样只会让故障实例把同步锁占得更久），而是把根因按跳拆解：单机下发慢就排查安全组规则爆炸与 `firewall_driver = openvswitch` 切换；RPC 排队就扩容 `rpc_workers` 并拆分 `rpc_state_report_workers`；批量扩容并发启动时则通过编排器控制单节点并发度。

再把视线切到热迁移场景：上一篇讲热迁移停机窗口时我们提到过，如果等虚拟机在目标机恢复运行后才慢吞吞地去解绑源机端口、重新触发目标机 `bind_port()` 和流表下发，网络中断时间动辄会拉长到几秒甚至十几秒。

为了压低这几秒钟的网络抖动，Neutron 从 Rocky 版本起推出了 `port-bindings-extended` 扩展（多端口绑定，Multiple Port Bindings），整个预绑定过程严格分成四次轻量 API 调用：第一，在热迁移开始前的 `pre_live_migration` 阶段，Nova 调 `POST /v2.0/ports/{id}/bindings` 为目标主机 `compute-02` 创建一条状态为 `INACTIVE` 的第二绑定记录；第二，目标节点的 `ovs-agent` 提前把桥接端口、本地 VLAN tag 和流表全铺好；第三，等到 QEMU 真正切过去那一瞬间，Nova 调 `PUT /v2.0/ports/{id}/bindings/compute-02/activate` 把新主机瞬间翻为 `ACTIVE`；第四，迁移彻底落定后，Nova 调 `DELETE /v2.0/ports/{id}/bindings/compute-01` 回收源节点旧绑定，几乎零感知完成网络交接。

为了让你在选型和排障时快速对照不同接入形态的握手结果，我把常见的 `vnic_type` 与 `vif_type` 组合整理成了下面这张对照表。

| `binding:vnic_type` | `binding:vif_type` | `vif_details` 关键特征 | `os-vif` 本地插线形态 | 代价与排障要点 |
| :--- | :--- | :--- | :--- | :--- |
| `normal` | `ovs` | `ovs_hybrid_plug: true`、`port_filter: true` | `tap → qbr (Linux Bridge) → qvb/qvo → br-int` | 兼容性稳、方便用 `iptables` 看安全组，但多一次网桥协议栈开销 |
| `normal` | `ovs` | `ovs_hybrid_plug: false`、`port_filter: true` | `tap → br-int`（原生 OVS 流表安全组） | 路径短、性能好，排障需适应看 `ovs-ofctl` 与 `conntrack` 而非 `iptables` |
| `normal` | `vhostuser` | `vhostuser_socket`、`datapath_type: netdev` | 用户态 OVS-DPDK 直接挂接大页共享内存 Socket | 极低转发延迟，但强依赖大页内存池、专属 CPU 绑定且迁移约束严 |
| `direct` | `hw_veb` | `vlan` + `binding:profile` 传入 `pci_slot` | 绕过 OVS，SR-IOV 网卡 VF 直通进客户机 | 接近物理线速，但默认放弃软交换安全组与标准热迁移能力 |
| 任意 | `binding_failed` | 为空或缺失 | 绑定失败，创建直接回滚进 `ERROR` | 查 `neutron-server` 日志：目标机 Agent `down`、`bridge_mappings` 缺失或不支持该 `vnic_type` |

这张表也顺手点破了为什么很多团队审批 SR-IOV 需求时会先问一句「你愿意放弃软交换安全组和常规热迁移吗」：每绕过一层控制面抽象，都要拿掉那一层顺带替你兜底的隔离和灵活能力，不存在白捡的性能。

## 控制面如何落地为节点隔离与网桥拓扑：Agent、命名空间与专栏边界

讲完 `Port Binding` 握手，我们最后往下探半层，看一看 Neutron 控制面的抽象对象究竟是怎样以「网桥骨架 + 网络命名空间」的物理形态停靠在节点上的——同时严守本篇边界，点到结构拓扑与控制面核验为止，不抢相邻数据面专栏的活。

在每台运行着 OVS 的计算节点上，`neutron-openvswitch-agent` 在主循环（`rpc_loop`）里持续监听 `br-int` 上的端口增删，通过批量 RPC（`get_devices_details_list` 与 `update_device_list`）从 `neutron-server` 拉取权威契约，并维护着最多三座分工明确的网桥：`br-int`（集成网桥，汇聚所有本地 `tap`、DHCP 接口与路由器内网口，给每张逻辑网络分配一个仅在本节点有效的本地 VLAN tag）、`br-tun`（隧道网桥，仅在 VXLAN/GRE 叠加网络模式下存在，负责把节点本地 VLAN tag 与全局统一的 `24` 位 VNI 做双向映射），以及 `br-ex` / `br-provider`（外部或物理网桥，通过成对的 `patch` 端口把特定 VLAN/Flat 流量送入物理交换机）。

正因为 `br-int` 的 VLAN tag 是纯本地的，同一张租户网络（譬如 `VNI = 1000`）在 `compute-01` 上被分到的本地 tag 可能是 `42`，到了 `compute-02` 上却可能是 `51`——这完全正常，两节点各自在自己的 `br-tun` 上做 `42 ↔ 1000` 与 `51 ↔ 1000` 的翻译即可。

而在网络节点上，`l3-agent`、`dhcp-agent` 和 `metadata-agent` 面临的是另一个棘手问题：同一台物理网络节点可能同时承载着五百个租户的虚拟路由器和子网 DHCP，而且这五百个租户完全可能都在用 `192.168.1.1` 作为自己的默认网关。

Neutron 给出的解答与我们在 [[云原生/Kubernetes核心原理与架构/03 为什么我们需要 Pod——从进程组、Infra 容器到原生 Sidecar 设计模式|Pod 共享网络命名空间]] 里看到的底层原语如出一辙：Linux Network Namespace。每一张启用了 DHCP 的网络都在网络节点上独享一个 `qdhcp-<network-id>` 命名空间，里面跑着只服务该子网的 `dnsmasq` 进程并持有一个 `device_owner=network:dhcp` 的接口（生产里通常设 `dhcp_agents_per_network = 2` 让两个网络节点各起一份实现高可用）；每一台虚拟路由器都独享一个 `qrouter-<router-id>` 命名空间，里面装着独立隔离的路由表、`iptables` NAT 规则以及指向 `nova-metadata-api` 的 `metadata-proxy` 代理。

既然日常排障一半以上的时间都在跟这两类命名空间打交道，我们不妨把 `qdhcp-<uuid>` 与 `qrouter-<uuid>` 的创建时机、内部接口构成和安全的运维清理边界一次彻底讲透。

先看 `qdhcp-<network-uuid>` 命名空间。它并不会在只创建了空 `Network` 时立刻冒出来，而是当管理员或租户在该网络下创建了至少一个 `enable_dhcp = true` 的 `Subnet`、且 `dhcp_agent_scheduler`（按默认权重或随机策略）把这张网络调度绑定给指定数量的活跃 `dhcp-agent` 之后，由被选中的 `dhcp-agent` 收到 `subnet_create_end` / `network_create_end` RPC 时在本节点拉起创建（如果后续发生 `dhcp-agent` 宕机或人工迁网，新的 Agent 也会在接管时创建同名命名空间）。

走进 `qdhcp-<network-uuid>` 内部，核心构件其实非常克制：一块名叫 `tap<11位port_id>` 的 OVS `internal` 类型接口（直接挂在 `br-int` 上，拥有对应租户子网的 `device_owner=network:dhcp` 保留 IP 和本地 VLAN tag），以及一个专门绑在这个命名空间里的 `dnsmasq` 进程（监听 `67/udp` 负责应答 `DHCPDISCOVER` 和维护租约，配置文件集中在宿主机的 `/var/lib/neutron/dhcp/<network-id>/` 目录下，包括 `host`、`addn_hosts`、`opts` 和 `leases`）。此外，当网络没有连接任何三层路由器且开启了 `enable_isolated_metadata = true`（或显式启用 `force_metadata = true`）时，`qdhcp` 的接口上还会额外多出一个 `169.254.169.254/32` 别名地址，并伴随拉起一个 `neutron-ns-metadata-proxy` 进程兜底元数据访问。

再看 `qrouter-<router-uuid>` 命名空间。它的创建时机取决于 `l3_agent_scheduler` 的调度绑定：只要你在控制面创建了一个 `Router` 并把它调度落到某台网络节点的 `l3-agent` 上（或在 DVR 模式下，当某台计算节点上落了绑定该路由器的浮动 IP 或活跃实例时，该计算节点也会按需派生路由器命名空间；而在 L3 HA VRRP 模式下，备节点也会同步建出同名 `qrouter-<router-uuid>`，只是处于 `BACKUP` 态不对外挂出活跃主 VIP），`l3-agent` 就会创建该命名空间并按路由器当前挂载关系动态装入最多三类接口（全部取自对应 Neutron 端口 UUID 的前 `11` 位字符）：

- `qr-<11位port_id>`：租户内网网关接口（`device_owner=network:router_interface`），挂在 `br-int` 上并打上对应子网的本地 VLAN tag，配置子网 `gateway_ip`（如 `10.10.20.1/24`）；一个路由器连着几个子网，里面就会有几块 `qr-` 接口。
- `qg-<11位port_id>`：外部网络出口（`device_owner=network:router_gateway`），挂在 `br-ex`（或经 `patch` 口转出）上，承载路由器默认的 SNAT 外部 IP 以及全部关联进来的浮动 IP `/32` 地址，同时命名空间默认路由指向物理外部网关。
- `ha-<11位port_id>`（仅开启 L3 HA 时出现）：挂在隐藏的 HA 内部网络里，通常使用 `169.254.192.0/18` 链路地址供多台网络节点上的 `keepalived` 进程互发 VRRP 心跳并选举主备。

伴随这些接口运行在 `qrouter-<router-uuid>` 里的核心进程通常有三类：由 `l3-agent` 托管的 `neutron-ns-metadata-proxy`（通过 `iptables` 将 `169.254.169.254:80` 重定向到本地代理，再走 UNIX Socket 转给宿主机 `metadata-agent`）、HA 路由器里的 `keepalived`（以及它的状态变化钩子脚本），以及启用 IPv6 SLAAC 时的 `radvd`。你可以直接在网络节点用下面这组只读命令，一次性把两个命名空间的真实构成看个通透：

```bash
# 查看 qdhcp 命名空间内的接口与绑定的 dnsmasq 进程
$ ip netns exec qdhcp-f1e2d3c4-5555-6666-7777-888899990000 ip -br addr
lo               UNKNOWN        127.0.0.1/8 ::1/128
tap7b8c9d0e-1f@if12 UP          10.10.20.2/24 169.254.169.254/32

$ ls -l /var/lib/neutron/dhcp/f1e2d3c4-5555-6666-7777-888899990000/
host  addn_hosts  opts  leases  pid  interface

# 查看 qrouter 命名空间内的三类接口与默认路由（含 L3 HA 场景示例）
$ ip netns exec qrouter-b9e8d7c6-1234-5678-90ab-cdef11223344 ip -br addr
lo               UNKNOWN        127.0.0.1/8 ::1/128
ha-2f3e4d5c-6a@if18 UP          169.254.192.15/18
qr-8a9b0c1d-2e@if21 UP          10.10.20.1/24
qg-4c5d6e7f-8a@if24 UP          172.16.100.12/24 172.16.100.88/32

$ ip netns exec qrouter-b9e8d7c6-1234-5678-90ab-cdef11223344 ip route show default
default via 172.16.100.1 dev qg-4c5d6e7f-8a
```

看懂上面输出里的几个锚点非常省心：`qdhcp` 里的 `10.10.20.2/24` 就是子网预留给 DHCP 服务的端口 IP，旁边并排的 `169.254.169.254/32` 表明该网络开启了孤立元数据代理；而 `qrouter` 里的 `172.16.100.12/24` 是 SNAT 默认出口 IP，紧挨着它挂在同一个 `qg-` 口上的 `172.16.100.88/32` 就是某台虚拟机绑定的浮动 IP。

在开启了 L3 HA（VRRP）的生产环境里，你排查某个路由器为什么「控制面显示 `ACTIVE`、但业务南北向断网」时，必须学会多看一层 `keepalived` 的主备真相。两台网络节点上会同时存在完全同名的 `qrouter-<router-uuid>` 命名空间，配置与监控脚本保存在宿主机的 `/var/lib/neutron/ha_confs/<router-id>/` 目录中；但同一时刻只有选举成为 `MASTER` 的那一台节点才会把 `qr-` 网关 IP、`qg-` 出口 IP 与浮动 IP `/32` 真正挂到内核接口上，`BACKUP` 节点的 `qr-` 与 `qg-` 上则空空如也。

当网络节点的 `keepalived` 发生主备切换时，内置的状态变更监控进程 `neutron-keepalived-state-change` 会立刻捕获状态跃迁，通过 RPC 把本节点的 `ha_state`（`active` 或 `standby`）汇报给 `neutron-server`。需要注意的是，如果两台网络节点之间的隐藏 HA 网络（`ha-` 接口所在的 `169.254.192.0/18` 段）因为物理交换机丢包或安全策略误拦了 VRRP 协议号 `112` 报文，两端都会以为对方宕机而同时升为 `MASTER`，从而引发极难排查的双主争抢 ARP 震荡。因此核验 L3 HA 路由器归属时，永远不要只看控制面列表里的 `ha_state`，务必同时登录主备节点在 `qrouter` 里跑 `ip -br addr` 看 `qg-` 外部口到底在谁身上挂着真实地址。

讲到运维清理边界时，你必须守住一条铁律：正常删除子网、解绑路由或迁走 Agent 时，命名空间应该由 Neutron Agent 自动回收（生产 `dhcp_agent.ini` 与 `l3_agent.ini` 通常需要确认已配置 `dhcp_delete_namespaces = True` 与 `router_delete_namespaces = True`；早期部分版本默认是 `False`，会日积月累留下成百上千个无人认领的空壳命名空间）。

一旦怀疑网络节点上积压了「孤儿命名空间」，绝对不能看见某个 `qrouter` 或 `qdhcp` 暂时没流量就顺手敲 `ip netns delete`，更严禁执行 `rm -rf /var/run/netns/*`——如果在活跃路由器上硬删命名空间，`l3-agent` 进程内存里的路由状态立刻会与内核脱节，甚至让正在跑着 `keepalived` 的 HA 节点瞬间丢掉主身份造成双主或断网。正确的核验与清理顺序必须走完三道门禁：第一，回到控制面核对 `openstack router show <uuid>` / `openstack network show <uuid>` 确实已不存在，或通过 `openstack network agent list --router <uuid>` 确认该对象已经不再调度到本节点；第二，优先采用控制面安全手段（对存活对象执行 `remove/add router` 触发迁移重建，或温和重启 `neutron-l3-agent` 触发全量对账）；第三，确认确实是控制面已删除的历史孤儿残骸后，先查 `ps -ef | grep <uuid>` 确认内部残留的 `dnsmasq`、`keepalived` 或 `neutron-ns-metadata-proxy` 已经退出（防止孤儿进程死握旧 netns inode 造成内存和挂载泄漏），再通过 `ovs-vsctl del-port` 清理对应废弃 `internal` 接口，最后才执行 `ip netns delete <ns>` 并顺手清理 `/var/lib/neutron/dhcp/<uuid>` 或 `/var/lib/neutron/ha_confs/<uuid>` 残留目录。

特别值得留意的是 `metadata` 这条控制面鉴权接力链：虚拟机开机时向链路本地地址 `169.254.169.254` 发起请求后，命名空间里的 `neutron-ns-metadata-proxy` 会通过 UNIX Socket 转发给宿主机上的 `neutron-metadata-agent`，由 Agent 查明源端口对应的实例 UUID 与租户 ID，并用双方提前约定好的 `metadata_proxy_shared_secret` 计算 HMAC 签名请求头（`X-Instance-ID-Signature`）再回源给 `nova-metadata-api`。因此，线上如果出现「网络全通、ping 外网也正常，唯独 `cloud-init` 一直拿不到主机名和 SSH 密钥返回 `403`」，第一嫌疑往往不是路由，而是 `neutron/metadata_agent.ini` 和 `nova.conf` 里的 `metadata_proxy_shared_secret` 没配成一模一样。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph CN["计算节点：compute-01"]
        TAP["tap 虚拟网卡<br/>(vm-a)"] --> BRINT["br-int<br/>(本地 VLAN tag=42)"]
        BRINT -->|"patch-tun"| BRTUN["br-tun<br/>(tag=42 ↔ VNI=1000)"]
    end

    subgraph NN["网络节点：network-01"]
        BRTUN2["br-tun<br/>(VNI=1000 ↔ tag=51)"] --> BRINT2["br-int<br/>(本地 VLAN tag=51)"]
        BRINT2 --> QD["qdhcp-net-uuid<br/>(dnsmasq + dhcp port)"]
        BRINT2 --> QR["qrouter-rtr-uuid<br/>(独立路由表 / NAT / metadata-proxy)"]
        QR --> BREX["br-ex<br/>(外部网桥)"]
        QR -.->|"UNIX Socket + HMAC 签名"| META["metadata-agent → nova-metadata-api"]
    end

    BRTUN <-->|"物理网络 Overlay 隧道"| BRTUN2
    BREX <--> PHY["物理交换机 / 外部网络"]

    classDef node fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef br fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef ns fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef ext fill:#44475a,stroke:#ff79c6,color:#f8f8f2

    class TAP,PHY ext
    class BRINT,BRTUN,BRTUN2,BRINT2,BREX br
    class QD,QR ns
    class META node
```

图 4 Neutron 控制面对象在计算节点与网络节点上的网桥骨架及命名空间隔离布局

从上面这张布局图里，你还可以顺手看清 Neutron 各组件发生故障时截然不同的控制面与数据面爆炸半径。

**对于 `neutron-server` 与单节点 `ovs-agent` 而言，由于实际转发流表已经由 `ovs-vswitchd` 编译固化进了 Linux 内核 datapath（或 DPDK 用户态），这两个进程短暂重启或宕机时存量运行中虚拟机的既有流量通常不受影响。** 真正受损的只是新端口创建、安全组变更以及迁移绑定。

不过，集中式 `l3-agent` 却截然不同：它所在的网络节点一旦宕机触发 `qrouter` 命名空间向备用网络节点重新调度漂移，所有挂在该路由器上的租户南北向流量都会出现数十秒的网关中断——也正因如此，生产巡检里除了盯死 Agent 心跳外，还得长期监控 `router` 在多个 `l3-agent` 之间的分布是否均衡（`openstack router list --long` 配合 `openstack network agent list --router <rtr-id>` 核对），防止所有租户的南北向命脉都挤在单台网络节点上。

日常确认「控制面契约是否真的落地到了节点上」，其实只需要下面三条极轻量级的只读核验命令：

```bash
# 1. 核验所有 Agent 心跳与状态（重点确认 ovs/l3/dhcp/metadata 全部 Alive :-)）
$ openstack network agent list -c "Agent Type" -c Host -c Alive -c State

# 2. 在网络节点核对命名空间数量与活跃路由器/DHCP 分布是否一致
$ ip netns list | sort | head -n 6
qdhcp-f1e2d3c4-5555-6666-7777-888899990000 (id: 3)
qrouter-b9e8d7c6-1234-5678-90ab-cdef11223344 (id: 1)

# 3. 在计算节点抽查 OVS 拓扑与端口本地 tag 是否对齐（不含流表逐跳 trace）
$ ovs-vsctl show | grep -A 4 -E "Bridge br-int|tap3c91a2e4"
    Bridge br-int
        Port tap3c91a2e4-7b
            tag: 42
            Interface tap3c91a2e4-7b
```

看懂上面第三段输出里关键的那一行 `tag: 42` 非常实用：控制面核验做到这一步，已经能确认 `Port` 不仅在数据库里存在，而且 `os-vif` 成功建出了 `tap`、`ovs-agent` 也成功打上了本地 VLAN 标签。同时还要提醒一句肌肉记忆级别的纪律——在排障查看 `qrouter` 或 `qdhcp` 里的接口时，千万别在根命名空间执行 `ip link` 或 `ip route`，更严禁在 `qrouter` 里随手敲 `iptables -F` 清空规则；所有命名空间操作都应当先确认只读命令并包裹在 `ip netns exec <ns> ...` 里面。

至于「`ovs-vsctl show` 看着一切正常、`status` 也是 `ACTIVE`，但两个虚机就是单向不通、小包通大包不通，或者 `dhcp`/`cloud-init` 莫名卡死」这类真正的数据面疑难杂症，该去哪里找答案呢？下面这张控制面与数据面分界分诊图，可以帮你在排障的第 1 分钟就把案件准确派给正确的工具链与专栏篇目。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    ERR["网络异常工单"] --> PCHK{"openstack port show<br/>查看 status 与 vif_type"}
    PCHK -->|"vif_type = binding_failed"| B1["控制面绑定失败<br/>查 neutron-server 日志、Agent 心跳<br/>及 bridge_mappings / vnic_type 配置"]
    PCHK -->|"status = DOWN"| D1{"所属实例是否在运行？"}
    D1 -->|"关机/未绑定"| DOK["正常状态，非 Neutron 故障"]
    D1 -->|"正在启动或运行"| D2["查 ovs-agent 心跳与 MQ<br/>确认 network-vif-plugged 回调是否超时"]
    PCHK -->|"status = ACTIVE 且 tap/tag 正常"| DP["控制面契约已落地<br/>正式进入数据面排查"]
    DP --> DP1["跨节点隧道 / MTU 大包丢弃 →<br/>云网络数据面 03 篇 + Neutron 07 篇"]
    DP --> DP2["OVS 流表 / datapath 缓存异常 →<br/>云网络数据面 02 篇"]
    DP --> DP3["安全组 / conntrack / NAT 异常 →<br/>云网络数据面 04 篇"]
    DP --> DP4["DHCP 拿不到 IP / metadata 超时 →<br/>云网络数据面 05 篇"]

    classDef entry fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef gate fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef ctrl fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef dp fill:#44475a,stroke:#f1fa8c,color:#f8f8f2

    class ERR entry
    class PCHK,D1 gate
    class B1,D2 ctrl
    class DOK ok
    class DP,DP1,DP2,DP3,DP4 dp
```

图 5 Neutron 控制面状态核验与相邻数据面故障定位专栏的分诊边界

从上图中不难看出，只要 `port` 停在 `binding_failed` 或「实例已开但 `status = DOWN`」，主战场就留在 Neutron 控制面（`neutron-server`、`ml2_conf.ini`、RabbitMQ 和 `ovs-agent`）；一旦 `status = ACTIVE`、`tap` 已挂上 `br-int` 且本地 `tag` 准确，继续盯着控制面 API 看就再也查不出花儿来了，此时你应当果断切换至 [[云原生/云网络数据面与故障定位/01 从虚机网卡到物理交换机——完整报文路径|01 从虚机网卡到物理交换机]]、[[云原生/云网络数据面与故障定位/02 OVS 的接口、端口、流表与 datapath|02 OVS 的接口、端口、流表与 datapath]]、[[云原生/云网络数据面与故障定位/03 Overlay 网络——VXLAN-Geneve、MTU 与分片|03 Overlay 网络]] 与 [[云原生/云网络数据面与故障定位/05 DHCP、Metadata 与 cloud-init|05 DHCP、Metadata 与 cloud-init]] 顺着真实报文逐跳取证。

需要交代的最后一条演进边界是：本文讲透的经典 ML2 + OVS + 集中式或 DVR Agent 架构，目前正逐渐在新建大型集群中向声明式南向架构 OVN（Open Virtual Network）迁移——在 OVN 下，`ovs-agent`、`dhcp-agent`、`l3-agent` 和 `metadata-agent` 大量被 OVN Northbound/Southbound 数据库与 `ovn-controller` 替代，不过最核心的四大对象模型、ML2 `precommit`/`postcommit` 事务框架以及 `Port Binding` 五字段握手契约依然几乎原封不动地延续了下来。你可以先在下一篇 [[云原生/OpenStack/07 Neutron 进阶——VXLAN、DVR 与安全组|07 Neutron 进阶——VXLAN、DVR 与安全组]] 里补齐传统数据面的核心特性，再对照 [[云原生/云网络数据面与故障定位/07 OVN——NB-SB 数据库、逻辑流到实际转发|07 OVN]] 俯瞰整个控制面到数据面的代际演进。

## 总结

在今天这篇文章中，我为你详细讲解了 OpenStack Neutron 的控制面架构设计，并刻意与数据面逐跳排查专栏划清了职责边界。

回顾整条主线，我们从 `nova-network` 无法支撑多租户重叠地址和 SDN 可插拔扩展的局限讲起，拆解了 `neutron-server` 的 `api_workers`、`rpc_workers` 与 `rpc_state_report_workers` 进程隔离，以及 `Network`、`Subnet`、`Port`、`Router` 四大核心对象模型——特别是为什么 `Port` 是所有网络接入的统一抽象、为什么 `device_owner` 是防误删的生命线；随后深入 ML2 插件的 `TypeDriver` 与 `MechanismDriver` 正交分解，点明了 `precommit` 与 `postcommit` 之间绝不能混淆的数据库事务边界；最后逐字段还原了 Nova 与 Neutron 握手的 `Port Binding` 五字段契约、Agent `configurations` 比对、`network-vif-plugged` 异步回调、`metadata_proxy_shared_secret` 签名与热迁移多端口绑定，并借助网桥骨架和 Linux Network Namespace 布局，帮你建立起了「`ACTIVE` 之前查控制面契约、`ACTIVE` 之后转数据面逐跳取证」的清晰心智。

带着这套控制面契约回到日常架构演进中，你会发现它和 Kubernetes 里的 CNI 插件接口如出一辙：稳定克制的抽象层把多变的底层实现关在插件后面，从而换取整个云平台的长期生命力。而在下一篇文章 [[云原生/OpenStack/07 Neutron 进阶——VXLAN、DVR 与安全组|07 Neutron 进阶——VXLAN、DVR 与安全组]] 中，我们将继续往下深挖一层，一起拆解多租户 Overlay 隧道、DVR 分布式路由与安全组/QoS 的架构权衡。

## 参考资料

1. OpenStack Official Documentation, *Neutron Architecture & ML2 Plugin*: https://docs.openstack.org/neutron/latest/admin/intro-os-networking.html
2. OpenStack Official Documentation, *ML2 Configuration Options & Type/Mechanism Drivers*: https://docs.openstack.org/neutron/latest/configuration/ml2-conf.html
3. OpenStack Official Documentation, *Multiple Port Bindings for Live Migration*: https://docs.openstack.org/neutron/latest/contributor/internals/live_migration.html
4. OpenStack Official Documentation, *`os-vif` Library & VIF Types*: https://docs.openstack.org/os-vif/latest/
5. OpenStack `neutron-lib` Source Code, `neutron_lib/plugins/ml2/api.py` (`MechanismDriver` Interface): https://opendev.org/openstack/neutron-lib
6. OpenStack Neutron Source Code, `neutron/plugins/ml2/plugin.py`, `neutron/plugins/ml2/managers.py` & `neutron/plugins/ml2/drivers/mech_agent.py`: https://opendev.org/openstack/neutron
7. Open vSwitch Official Documentation, `ovs-vsctl` & Bridge Architecture: https://docs.openvswitch.org/en/latest/
