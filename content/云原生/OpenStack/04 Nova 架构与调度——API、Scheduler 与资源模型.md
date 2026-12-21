---
title: "04 Nova 架构与调度——API、Scheduler 与资源模型"
date: 2026-12-16
tags: [OpenStack, 调度, 分布式系统, 虚拟化, 故障排查]
keywords: [Nova, Placement, ResourceProvider, Inventory, Allocation, Traits, AllocationCandidates, FilterScheduler, CellsV2, conductor]
aliases: [Nova架构与调度, Placement资源账与两阶段调度]
---

# 04 Nova 架构与调度——API、Scheduler 与资源模型

**摘要：**

在弄清楚 KVM、QEMU 和 libvirt 如何在单机上把一台虚拟机拉起来之后，你马上会撞上下一个核心问题：当集群规模来到几百台宿主机时，到底由谁来决定这台虚拟机落在哪台机器上，又是谁在多线程并发请求里确保两台虚拟机不会把同一核 CPU 或同一份内存记两遍账。本文把原有的 Nova 调度框架与 Placement 资源账模型完整贯通，沿着「职责边界收缩与凭证收敛 → Placement 四原语与嵌套拓扑 → 两阶段调度与乐观并发占位 → 超分、Flavor 规格与拓扑碎片 → 四类账实不符与常态对账实战」这条因果链，为你彻底讲透 Nova 的架构演进与资源调度机制。文章不仅借助真实的 `nova-manage cell_v2`、Placement REST 载荷、`nova-scheduler` 过滤日志与 `virsh dumpxml` 逐段还原一次创建请求的完整链路，还系统拆解了未回收幽灵占用、迁移双倍残留、外部变更漂移与计算偏差四类账错根因，帮助你精确分辨「资源真的不够」「并发竞态 409 重试」与「账本虚高导致有资源却调度失败」。

## 从单机大杂烩到职责拆解：Nova 为什么必须把权限和账本往外推

今天我和你分享的主题是：Nova 架构与两阶段调度，以及支撑整套调度决策的 Placement 资源账模型。

在上一篇 [[云原生/OpenStack/03 虚拟化地基——KVM、QEMU 与 libvirt|03 虚拟化地基]] 中，我们已经把计算节点上的执行栈拆解清楚了：Nova 自己从来不直接模拟一块虚拟网卡或一段客户机内存，真正把虚拟机跑起来的是内核里的 KVM 模块、用户态的 QEMU 进程和中间传话的 libvirt。

不过，一旦视角从单台宿主机拉升到整个集群，事情立刻变得复杂起来。

在集群维度上，你面对的是成百上千台异构服务器、不断涌入的并发创建请求以及随时可能掉线的节点，而 Nova 扮演的正是整座云计算平台的「调度中枢与生命周期管家」。

回到 2010 年 OpenStack 刚诞生的时候，NASA 的 Nebula 计算平台与 Rackspace 的存储平台合二为一，计算服务 Nova 其实是当时整个平台里最庞大的一只「大杂烩」。

早期的 Nova 不仅管虚拟机创建与调度，还亲自背着 `nova-volume`（块存储管理）和 `nova-network`（网络桥接与 `iptables` 管理），几乎把今天 OpenStack 一大半的职能都焊死在同一个代码仓库与同一套数据库里。

如果你做一次反事实推演，假设直到今天网络、存储和资源记账依然全都留在 Nova 内部，整个系统很快就会在三个地方同时撞墙。

第一处撞墙是迭代节奏互相拖死：网络虚拟化从早期网桥演进到 VXLAN、DVR 和硬件卸载的速度远快于计算管理，绑在同一个发布周期和代码库里意味着每一次网络变更都要回归计算主链路，故障域也毫无隔离。

第二处撞墙是信任域失控：成百上千台计算节点直接运行着 `nova-compute`，如果让它们像早期版本那样直接连入控制面的 MariaDB 数据库，那么任何一台宿主机被租户逃逸或被入侵，攻击者拿到的就是整朵云核心数据库的最高读写凭证。

第三处撞墙是资源账本无法共享：Ironic 要管理裸机节点，Cinder 要记录共享存储池容量，Cyborg 要登记 GPU 和 FPGA 加速器，Neutron 在较新版本里还要按物理网卡队列核算最小保证带宽，如果资源清单依然锁在 Nova 私有的 `compute_nodes` 表里，其他服务除了写丑陋的跨库查询之外别无他法。

也正因为如此，Nova 在过去十余年里的每一次重大版本演进，其实都在做同一件事——不断地收缩职责边界、收敛敏感凭证、把公共状态抽象成独立服务。

在 2012 年的 Folsom 版本里，`nova-volume` 拆出去成为了 Cinder，`nova-network` 逐步让位于 Quantum（即后来的 Neutron）；在 2013 年的 Grizzly 版本里，社区引入了 `nova-conductor`，彻底切断了计算节点对数据库的直连。

到了 2016 年的 Newton 版本，Placement API 以 Nova 内部子模块的形式诞生，并于 2019 年的 Stein 版本正式独立成拥有自己代码仓库与数据库的 `placement-api` 服务；而在 2020 年的 Victoria 版本前后，负责控制面水平扩展的 Cells v2 架构也全面走向成熟。

**Nova 演进史里最值得记住的一条架构铁律是：核心服务之所以越来越克制，不是因为它能干的活变少了，而是因为敏感凭证必须收敛进最小信任域，跨领域共享的账本必须抽离成独立契约。**

下面这张组件拓扑图完整展示了现代 OpenStack（含 Cells v2 分层）里 Nova 各角色的部署位置与通信边界。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    CLIENT["用户 / CLI / 上游编排"] -->|"REST /v2.1 + 微版本头"| API["nova-api<br/>唯一对外入口与参数校验"]
    API -->|"查询/写入全局映射"| APIDB[("nova_api DB<br/>flavors / cell_mappings")]
    API -->|"未调度或失败实例落库"| CELL0[("nova_cell0 DB<br/>无 compute 的失败暂存库")]
    API -->|"RPC 投递调度请求"| SCH["nova-scheduler<br/>两阶段选主机"]
    SCH -->|"HTTP GET /allocation_candidates<br/>PUT /allocations"| PL["placement-api<br/>独立 WSGI + placement DB"]
    API -->|"RPC 调用 super conductor"| SUPCON["nova-conductor（Super）<br/>全局协调与跨 cell 编排"]
    SUPCON --> MQ["Cell 1 RabbitMQ<br/>消息总线"]
    MQ --> CON1["Cell 1 nova-conductor<br/>数据库代理（收敛 DB 凭证）"]
    CON1 --> CDB1[("nova_cell1 DB<br/>instances / migrations")]
    MQ --> CMP1["nova-compute-01<br/>无 DB 凭证"]
    MQ --> CMP2["nova-compute-02<br/>无 DB 凭证"]
    CMP1 -.->|"HTTP 上报 inventory / trait"| PL
    CMP1 -.->|"libvirt Python 绑定"| KVM1["libvirtd / QEMU / KVM"]
    CMP2 -.->|"libvirt Python 绑定"| KVM2["libvirtd / QEMU / KVM"]

    classDef api fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef ctrl fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef store fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef node fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class CLIENT,API,SCH,PL api
    class SUPCON,CON1,MQ ctrl
    class APIDB,CELL0,CDB1 store
    class CMP1,CMP2,KVM1,KVM2 node
```

图 1 现代 Nova（含 Cells v2 与独立 Placement）的控制面组件拓扑与凭证隔离边界

如上图所示，`nova-api` 是唯一对外暴露 `/v2.1` 计算 REST 接口（以及供虚拟机通过 `169.254.169.254` 拉取元数据的 `nova-metadata-api`）的入口，而 `nova-compute` 则被彻底挡在数据库之外，只能经由 [[云原生/OpenStack/02 控制面三件套——MariaDB、RabbitMQ 与 Keystone|02 控制面三件套]] 里的 RabbitMQ 与控制面的 `nova-conductor` 交互。

在 `oslo.messaging` 消息模型里，组件之间还严格区分了同步 `RPC call`（调用方阻塞等待响应，受 `rpc_response_timeout` 限制）和异步 `RPC cast`（投递进 RabbitMQ 立刻返回）。

举个例子，当你发起 `POST /v2.1/servers` 创建请求时，`nova-api` 先完成 Keystone 鉴权、配额核扣和数据库落位，随即通过异步 `cast` 把任务交给 `super conductor` 并马上向你返回 HTTP `202 Accepted`——这就是为什么「接口秒回 202」绝不代表虚拟机已经建好；而 `super conductor` 转头向 `nova-scheduler` 问路时，用的却是同步 `RPC call`，一旦 RabbitMQ 队列积压或调度器进程打满，请求就会卡在 `scheduling` 直到超时报出 `MessagingTimeout`。

顺着这张架构图，还有一个非常实用的能力边界值得提前查验，那就是 `nova-api` 的微版本（Microversion）机制。与 Kubernetes 给资源挂 `v1alpha1`、`v1` 不同，OpenStack Nova 在同一个 `/v2.1` 路径下通过请求头 `X-OpenStack-Nova-API-Version` 协商接口语义，比如你想在查询迁移时读取新字段，就必须在客户端显式指定最低微版本。

```bash
$ curl -s -H "X-Auth-Token: $OS_TOKEN" \
  -H "X-OpenStack-Nova-API-Version: latest" \
  http://10.18.0.10:8774/v2.1/ | python3 -m json.tool | grep -E 'version|min_version|status'
        "min_version": "2.1",
        "status": "CURRENT",
        "version": "2.95"
```

从上面的输出里可以看到，当前集群支持从 `2.1` 到 `2.95` 的完整微版本区间。在编写自动化运维脚本时，我建议你把 `X-OpenStack-Nova-API-Version` 显式固定到一个具体的兼容版本号上（而不是盲目填 `latest`），因为服务端升级后 `latest` 可能会改变字段结构或必填约束，而钉死微版本能让老脚本在集群大版本升级后依然保持确定行为。

再来看图里另一个经常让人摸不着头脑的设计：`cell0` 数据库与 `nova-manage cell_v2` 路由表。在 Cells v2 架构里，全局库 `nova_api` 保存的是 `flavors`、`host_mappings` 与 `cell_mappings` 这类路由元数据，每个业务 Cell（如 `cell1`）拥有自己独立的 RabbitMQ 与 `nova_cell1` 数据库，把故障域和消息吞吐瓶颈限制在几百台节点的单元格内；而 `cell0` 是一个没有任何 `nova-compute` 节点的特殊数据库，专门用来收容那些连调度阶段都没通过就被塞进 `ERROR` 状态的「无主失败实例」。

```bash
$ nova-manage cell_v2 list_cells --verbose
+-------+--------------------------------------+------------------------------------------+------------------------------------------------+----------+
|  Name |                 UUID                 |              Transport URL               |              Database Connection               | Disabled |
+-------+--------------------------------------+------------------------------------------+------------------------------------------------+----------+
| cell0 | 00000000-0000-0000-0000-000000000000 |                 none:///                 | mysql+pymysql://nova:***@10.18.0.10/nova_cell0 |  False   |
| cell1 | a7c12d9e-4b02-4f11-9a88-112233445566 | rabbit://nova:***@10.18.0.11:5672/       | mysql+pymysql://nova:***@10.18.0.10/nova_cell1 |  False   |
+-------+--------------------------------------+------------------------------------------+------------------------------------------------+----------+
```

请看上面 `cell0` 那一行标志性的 `Transport URL: none:///`——它压根没有连接任何消息队列，只负责把调度失败的实例行稳稳存下来方便用户查询 `fault` 报错信息。线上还有一个极高频的新手翻车点：当你刚刚扩容上线一台新计算节点 `compute-09`、看到 `openstack compute service list` 里已经显示 `up` 之后，却发现调度器死活不往这台机器放实例，原因往往就是忘了在控制节点执行 `nova-manage cell_v2 discover_hosts --verbose` 把它登记进 `nova_api.host_mappings` 路由表里。

需要注意的是，在规模低于两百台计算节点的小型集群里，你通常只需要部署一个业务 Cell（`cell1`）外加必选的 `cell0` 即可，没必要为了追求架构时髦过早拆分多 Cell，因为跨 Cell 迁移动作涉及复杂的数据行搬迁与边界限制，会明显拉高日常排障成本。

不过一旦集群迈过千台物理机门槛，拆透 Cells v2 三类数据库（`nova_api`、`nova_cell0`、`nova_cell1`/`cell2`）的精确表分工和故障隔离边界，就成了避免全站雪崩的必修课。首先是全局唯一的 `nova_api` 库：它里面不存放运行态的完整 `instances` 行，而是专门管着三张核心路由表——`cell_mappings`（记录每个 Cell 的数据库连接串与 `transport_url`）、`host_mappings`（记录 `compute-09` 这类计算节点归属哪一个 Cell）、`instance_mappings`（记录每台 `instance_uuid` 落在哪个 `cell_uuid` 里），外加实例还没选定目标 Cell 之前的临时待建订单 `build_requests` 与 `request_specs`。当你发起 `GET /v2.1/servers/{uuid}` 查询时，`nova-api` 必须先查 `nova_api.instance_mappings` 拿到目标 Cell UUID，再动态切到对应的 `nova_cell*` 库里读出完整实例详情。

其次是同样全局唯一的 `nova_cell0` 库：它的 `Transport URL` 永远是 `none:///`，背后不挂任何消息队列和 `nova-compute`。凡是在调度阶段就失败（例如 `No valid host was found`）或还没来得及派发到业务 Cell 的实例，都会被 `super conductor` 移入 `nova_cell0.instances` 并记录 `instance_faults` 报错详情，既让用户查得到死因，又避免大量失败脏数据挤爆活跃业务 Cell 的主库表空间。

最后是真正承载算力的业务 Cell（如 `nova_cell1`、`nova_cell2`）：每个 Cell 都拥有自己独立的 MariaDB Schema、独立的 RabbitMQ 集群以及专职代理本 Cell 数据库写入的 `cell nova-conductor`。这种按单元格水平切分的设计划出了清晰的故障爆炸半径：假设 `cell1` 专属的 RabbitMQ 发生了网络分区或者 `nova_cell1` 遇到长事务锁表，受影响的主要是落在 `cell1` 里的创建与状态变更，`cell2` 上的计算节点只要还能连上全局的 `nova_api`、Keystone 与 Placement，依然可以继续正常承接新建业务。

当然，多 Cell 隔离并不是毫无代价。第一个边界出现在「跨 Cell 列表聚合」上：执行不带过滤条件的 `openstack server list` 时，`nova-api` 必须并发去 `cell0`、`cell1`、`cell2` 做 scatter-gather（散列汇总）查询；万一 `cell1` 数据库此时失联，现代 Nova 会依据 `[api] list_records_by_skipping_down_cells = True` 跳过故障 Cell 或将其记录降级标记，避免一个分片挂掉把整个列表接口拖成全量 500，但代价是运维人员可能会误以为「`cell1` 的虚机怎么凭空消失了」。第二个边界则出现在「跨 Cell 调度与迁移」上：虽然 `nova-scheduler` 从 Placement 拿到的是全局候选主机、选中 `cell2` 后由 `super conductor` 把任务精准投递到 `cell2` 消息总线并将实例行从 `build_requests` 搬入 `nova_cell2.instances`，但实例一旦落地，后续如果想跨 Cell 做冷迁移或 `resize`，就必须由 `super conductor` 跨越两套数据库和两套消息总线执行数据行搬迁与重建（且默认受独立权限策略管控）；至于跨 Cell 的热迁移，由于涉及双套 RabbitMQ 与可能不同的共享存储池边界，在很多生产部署里依然会被显式禁掉，宁可按「一个业务域或一个 AZ 对齐一个 Cell」来规避跨 Cell 搬家的复杂风险。

另外，由于 `nova-api`、`nova-scheduler`、`nova-conductor` 和 `nova-compute` 共用同一份配置文件名 `nova.conf`，线上最容易出现的配置错位就是把 `[scheduler]` 或 `[database]` 段落误分发到计算节点上，虽然进程启动时不会报错，却会让排查人员误以为参数已经生效，下面是一份按控制面与计算面角色剥离的关键配置对照：

```ini
# 控制节点 nova.conf 关键片段（仅 nova-api / nova-scheduler / nova-conductor 读取）
[DEFAULT]
transport_url = rabbit://nova:***@10.18.0.11:5672,nova:***@10.18.0.12:5672/
service_down_time = 120

[database]
connection = mysql+pymysql://nova:***@10.18.0.10/nova_cell1

[api_database]
connection = mysql+pymysql://nova:***@10.18.0.10/nova_api

[scheduler]
max_attempts = 3
workers = 4

# 计算节点 nova.conf 关键片段（严禁出现 [database] 连接串）
[DEFAULT]
transport_url = rabbit://nova:***@10.18.0.11:5672,nova:***@10.18.0.12:5672/
compute_driver = libvirt.LibvirtDriver

[placement]
auth_type = password
auth_url = http://10.18.0.10:5000/v3
project_name = service
username = placement
region_name = RegionOne
```

注意看计算节点片段里特意省去了 `[database]` 与 `[api_database]`，而且保留了 `[placement]` 鉴权段落：这意味着现代 `nova-compute` 虽不直连 MariaDB，却会在自身启动及周期性 `update_available_resource` 任务里直接通过 HTTP API 向 `placement-api` 维护所在宿主机的资源清单。

同时也可以留意 `[DEFAULT]` 里的 `service_down_time = 120`（默认 `60` 秒），控制面判定某台 `nova-compute` 是否失联的心跳超时就靠它控制，网络短暂抖动几秒如果直接把节点判死剔除调度池，反而会引发不必要的调度倾斜与误告警。

最后顺手提一句与日常排障息息相关的 VNC 控制台链路：当你连不上某台实例的网页终端时，`nova-novncproxy` 是把用户的 WebSocket 连接中转到对应计算节点上的 QEMU VNC 监听端口，它并不直连数据库也不走调度器，所以排查顺序永远是「浏览器令牌有效性 → `nova-novncproxy` 进程与地址 → 计算节点 VNC 监听与防火墙」。

## Placement 的通用账本模型：ResourceProvider、Inventory、Allocation 与 Traits

讲清楚 Nova 各个组件的位置后，我们接下来直奔整套调度体系里最核心、也最容易让人看花眼的账本心脏：Placement 服务。

要理解为什么调度失败时明明宿主机很空却死活报 `No valid host was found`，我们不妨先借用仓库台账打一个比方：如果每来一单发货请求，管理员都得亲自跑遍三百间仓库挨个数货架，那整个调度系统在几十并发下就会瞬间瘫痪；于是仓库管理员改用一本集中式台账，先看台账决定给哪个库房划货位，再去库房提货。

这个比方只用来帮你建立直觉，回到 OpenStack 的规范术语里，这本集中式台账正是 Placement，它用四类严谨且正交的对象把全平台异构资源统一建模下来。

第一类对象是 Resource Provider（资源提供者，简称 RP）：它代表任何能够向外提供定量资源的实体。最常见的 RP 是一台计算节点本身，不过从嵌套资源提供者（Nested Resource Providers）模型成熟之后，一台宿主机可以被建成一棵树——根节点是整台宿主机，子节点可以代表 NUMA 节点、某张 SR-IOV 物理网卡（PF）甚至某颗带 vGPU 切分能力的 GPU 卡，而跨多台宿主机共享的 Ceph RBD 或 NFS 存储池则被建模成独立于计算节点之外的共享提供者（Sharing Provider），通过同一个 `Host Aggregate` UUID 跟计算节点关联起来。

第二类对象是 Inventory（资源清单）：它挂在某一个 RP 名下，按资源类（Resource Class，例如标准的 `VCPU`、`PCPU`、`MEMORY_MB`、`DISK_GB`、`NET_BW_EGR_KILOBIT_PER_SEC`，或自定义的 `CUSTOM_FPGA_XILINX`）精确记录该提供者「总共有多少、扣掉多少不可分配保留量、支持多大超分、单次分配步长和上下限是什么」。

第三类对象是 Allocation（资源分配）：它记录「某一个 Consumer（消费者，比如一台虚拟机 UUID 或一次迁移任务的 UUID）当前占用了哪几个 RP 上的哪些资源类各多少单位」。一条 Allocation 的生命周期理论上严格绑定「调度选定或创建占位 → 删除或迁出释放」。

第四类对象是 Traits（特性标签）：如果说 Inventory 回答的是「有多少定量资源」，那么 Traits 回答的就是「这个提供者具备哪些定性能力」，比如 `HW_CPU_X86_AVX512` 代表指令集特性、`STORAGE_DISK_SSD` 代表本地盘介质、`COMPUTE_STATUS_DISABLED` 是 Nova 在节点被禁用调度时自动打上的标准标签，而自定义场景则可以打上 `CUSTOM_RACK_A` 或 `CUSTOM_EXCLUSIVE_TENANT_X`。

为了让你一眼看清这四个原语如何在同一台宿主机上协同表达复杂硬件，我把典型的嵌套 RP 树与共享存储池画成了下面这张结构图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    ROOT["Root RP: compute-01<br/>VCPU: 64 / MEMORY_MB: 262144<br/>Trait: CUSTOM_SSD"] --> NUMA0["Child RP: NUMA-0<br/>PCPU: 32 / MEM: 131072<br/>Trait: HW_CPU_X86_AVX512"]
    ROOT --> NUMA1["Child RP: NUMA-1<br/>PCPU: 32 / MEM: 131072<br/>Trait: HW_CPU_X86_AVX512"]
    NUMA0 --> PF0["Child RP: ens3f0 (SR-IOV PF)<br/>NET_VF: 64<br/>Trait: CUSTOM_PHYSNET_DATA"]
    CEPH["Sharing RP: ceph-pool-vms<br/>DISK_GB: 512000<br/>Trait: MISC_SHARES_VIA_AGGREGATE"] -.->|"共享 Aggregate UUID"| ROOT
    CONSUMER["Consumer: vm-uuid-91a4<br/>(generation = 2)"] -->|"Allocation: PCPU=8, MEM=16384"| NUMA0
    CONSUMER -->|"Allocation: DISK_GB=100"| CEPH

    classDef root fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef child fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef share fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef cons fill:#44475a,stroke:#ff79c6,color:#f8f8f2

    class ROOT root
    class NUMA0,NUMA1,PF0 child
    class CEPH share
    class CONSUMER cons
```

图 2 Placement 的嵌套资源提供者树、共享存储池与 Allocation 记账关系

从上图中不难看出，Placement 之所以能够摆脱「一张表只装得下 CPU 和内存」的局限，靠的正是把**数量账（Inventory）、能力标签（Traits）、拓扑归属（Tree / Aggregate）和占用流水（Allocation）彻底拆开**。当一台虚拟机既需要 `NUMA-0` 上连续的 `8` 颗独占物理核、又挂载了一张 `SR-IOV` 网卡、同时系统盘落在共享 `ceph-pool-vms` 上时，这笔消费账不再需要强行揉进同一行记录里，而是可以原子性地分别扣在 `NUMA-0` 与 `ceph-pool-vms` 两个提供者身上。

特别需要点透图中 `Sharing RP`（共享存储池提供者）的工程价值：在早期没有共享提供者概念时，假设五十台计算节点共同挂载同一个 `100 TB` 的 Ceph 或 NFS 共享存储池，每台 `nova-compute` 都会傻乎乎地向控制面上报「我本地有 `100 TB` 空闲磁盘」，于是监控面板和调度器把五十台节点的磁盘加起来，赫然以为集群拥有 `5 PB` 总容量。

而在 Placement 里，管理员只需要建立一个代表该共享池的 RP、给它打上标准 Trait `MISC_SHARES_VIA_AGGREGATE`，再用同一个 `Aggregate UUID` 把它和那五十台计算节点绑在一起，Placement 就会把五十台节点共用的一份 `DISK_GB` 准确算作同一本账，彻底根除虚增容量的历史顽疾。

```bash
# 创建一个代表共享 Ceph RBD 池的 Resource Provider 并关联聚合组
$ openstack --os-placement-api-version 1.29 resource provider create ceph-pool-vms
$ openstack --os-placement-api-version 1.29 resource provider trait set \
  --trait MISC_SHARES_VIA_AGGREGATE <ceph-rp-uuid>
$ openstack --os-placement-api-version 1.29 resource provider aggregate set \
  --aggregate <shared-storage-agg-uuid> <ceph-rp-uuid>
```

接下来我们直接用 `openstack resource provider` 命令行把一台计算节点上的账本翻出来看，记得加上 `--os-placement-api-version` 显式指定微版本，否则很多与嵌套和 `consumer_generation` 相关的字段会被老默认版本隐藏。

```bash
$ openstack --os-placement-api-version 1.29 resource provider list -c uuid -c name -c generation
+--------------------------------------+------------+------------+
| uuid                                 | name       | generation |
+--------------------------------------+------------+------------+
| 7a1d8c22-4f9b-4e11-8c33-9b7a2d11e001 | compute-01 |         47 |
| 9e4b1a08-1c2d-4a88-b102-3c5f7e88d002 | compute-02 |         31 |
+--------------------------------------+------------+------------+

$ openstack --os-placement-api-version 1.29 resource provider inventory show \
  7a1d8c22-4f9b-4e11-8c33-9b7a2d11e001 VCPU -f yaml
allocation_ratio: 2.0
max_unit: 64
min_unit: 1
reserved: 4
step_size: 1
total: 64

$ openstack --os-placement-api-version 1.29 resource provider usage show \
  7a1d8c22-4f9b-4e11-8c33-9b7a2d11e001 -f yaml
DISK_GB: 420
MEMORY_MB: 114688
VCPU: 40
```

把上面 `inventory show` 和 `usage show` 的输出合在一起算一笔账，你就能立刻明白为什么排查时绝对不能只看 `total` 和 `used` 两个数字。

Placement 判定一个 RP 对某个资源类的可分配上限（allocatable capacity），遵循下面这条固定算式：`allocatable = (total - reserved) * allocation_ratio`，而当前剩余可分配量则是 `remaining = allocatable - used`。

代进上面 `compute-01` 的数值：`total` 是 `64`，给宿主机操作系统与守护进程预留的 `reserved` 是 `4`，超分比 `allocation_ratio` 是 `2.0`，因此账面总可分配核数是 `(64 - 4) * 2.0 = 120` 核，减去当前已经占用的 `VCPU: 40`，剩余还能分配 `80` 核。如果你粗心只瞄了一眼 `64` 和 `40`，就会误判「只剩 24 核可用」；反过来，假设另一台节点把 `reserved` 错配成了 `64` 或者把 `allocation_ratio` 设成 `1.0`，哪怕物理机完全空转，账本上算出来的 `remaining` 也可能是 `0`。

需要注意的是，Inventory 里还有 `min_unit`、`max_unit` 与 `step_size` 三个约束字段：只要请求的资源量小于 `min_unit`、大于 `max_unit`，或者不能被 `step_size` 整除（常见于大页内存或特定 vGPU 分片规格），即使总余量绰绰有余，Placement 也不会把这台机器选进候选列表。

不仅如此，在 `nova/virt/libvirt/driver.py` 的 `update_provider_tree()` 方法里，这些 `Inventory` 字段正是直接从宿主机实时硬件状态和 `nova.conf` 预留配置合成出来的——比如 `reserved_host_memory_mb` 直接填进 `MEMORY_MB.reserved`，`reserved_host_disk_mb` 填进 `DISK_GB.reserved`，而 `cpu_shared_set` 与 `cpu_dedicated_set`（自 Train 版本起取代老旧的 `vcpu_pin_set`）分别决定上报多少 `VCPU` 总量和 `PCPU` 总量。

如果你想把一台机器上新增的定制能力（比如带 `AVX-512` 指令集或专属业务池标签）暴露给调度器，也可以直接在 Placement 上查看或管理对应的 Traits：

```bash
$ openstack --os-placement-api-version 1.29 resource provider trait list \
  7a1d8c22-4f9b-4e11-8c33-9b7a2d11e001 -f value
HW_CPU_X86_AVX512
COMPUTE_NODE
CUSTOM_TIER_GOLD
```

这里的 `COMPUTE_STATUS_DISABLED` 是非常值得留意的一个标准 Trait：当你执行 `openstack compute service set compute-01 nova-compute --disable` 摘除一台节点时，现代 Nova 会自动往这台节点的 RP 上打上 `COMPUTE_STATUS_DISABLED` 标签；这样一来，哪怕集群里有一千台主机而其中两百台正在维护，Placement 在第一阶段的 SQL 预过滤里就可以直接通过 `!COMPUTE_STATUS_DISABLED` 排除它们，连进入 `nova-scheduler` 内存循环的机会都不用给。

同样地，如果你的集群接入了 FPGA 或特殊加速卡，也不再需要像早年那样修改 Nova 调度器代码：只需在 Placement 里通过 `openstack resource class create CUSTOM_FPGA_XILINX` 创建自定义资源类，把卡数量写进对应宿主机的 Inventory，再在 Flavor `extra_specs` 里声明 `resources:CUSTOM_FPGA_XILINX=1`，整条调度和防超卖链路就自动打通了。

需要明确的是，Trait 列表里的 `COMPUTE_*` 与 `HW_*` 前缀受 `os-traits` 标准库约束，而业务自定义 Trait 与自定义资源类都必须以 `CUSTOM_` 开头且全大写。另外，回顾 Placement 的几个关键微版本里程碑（`1.10` 引入 `allocation_candidates`、`1.14` 引入 `consumer_generations`、`1.22` 支持 `!` 禁用 Trait、`1.29` 成熟嵌套提供者 `in_tree` 查询），排查老集群时一定要先确认现场微版本支持到哪里，避免误把低版本缺少能力当成接口故障。

## 两阶段调度的完整链路：从 AllocationCandidates 到 Filter、Weigher 与原子占位

现在我们手里已经有了 Placement 这本通用账本，接下来真正关键的问题就来了：当用户提交一个「创建 8 vCPU、16 GB 内存、带 `AVX-512` 特性」的请求后，OpenStack 究竟是怎样在几百毫秒内从上千台节点里选出最合适的那一台，并且保证并发场景下绝不会出现两个请求抢走同一份资源的呢？

早期 OpenStack 的纯 FilterScheduler 做法其实非常笨重：`nova-scheduler` 每次接到调度请求，都要把整个集群里全部计算节点的资源行一次性从 MariaDB 拉进 Python 内存里，然后一台一台挨个跑完十几个 Filter；一旦集群扩展到几千台节点、并发请求同时涌入，光序列化与 Python 循环就能把调度器打满，更可怕的是两个调度进程同时在内存里看到「节点 A 还有 8 核」后同时把任务扔给节点 A，最终只能等节点 A 本地 `claim` 失败后再通过重试把请求踢回队列，引发著名的「重试风暴」。

为了根治这个结构性瓶颈，从 Pike 版本起、并在 Queens 与 Train 版本全面定型的现代 Nova 采用了两阶段调度加乐观并发占位模型：第一阶段交给 `placement-api` 用数据库 SQL 精确筛选出满足资源量、Trait、树状拓扑与共享 Aggregate 的候选集 `AllocationCandidates`；第二阶段再由 `nova-scheduler` 对缩减后的候选集执行内存级 Host Filters 与 Weighers 打分排序，并在把任务投递给 `nova-compute` 之前，先以乐观并发锁原子性地向 Placement 写入 `Allocation` 占位。

为了把这条多组件接力的完整路径印在脑海里，我们顺着下面这张时序图从头到尾走一遍。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant U as 用户 / CLI
    participant API as nova-api
    participant SUP as nova-conductor
    participant SCH as nova-scheduler
    participant PL as placement-api
    participant CMP as nova-compute

    U->>API: "1. POST /v2.1/servers (8 vCPU, 16G)"
    API->>API: "校验配额与参数，写入 nova_cell0/cell1 (BUILDING)"
    API->>SUP: "2. RPC cast schedule_and_build_instances"
    SUP->>SCH: "3. RPC call select_destinations (RequestSpec)"
    SCH->>PL: "4. GET /allocation_candidates (资源+Traits+limit)"
    PL-->>SCH: "5. 返回 allocation_requests 与 provider_summaries"
    SCH->>SCH: "6. Filter 过滤 + Weigher 打分排序"
    SCH->>PL: "7. PUT /allocations/{vm_uuid} (携带 RP generation)"
    alt "并发冲突 HTTP 409"
        PL-->>SCH: "409 Conflict (generation 已过期)"
        SCH->>SCH: "切换候选列表下一台并重新 claim"
    else "占位成功 HTTP 204"
        PL-->>SCH: "204 No Content (资源账已锁定)"
    end
    SCH-->>SUP: "8. 返回选中主机 + alternate_hosts 列表"
    SUP->>CMP: "9. RPC cast build_and_run_instance"
    CMP->>CMP: "10. 本地 claim / Neutron 绑端口 / Glance 镜像 / libvirt 启动"
    alt "build 成功"
        CMP->>SUP: "11. 回写 vm_state=active, task_state=None"
    else "build 失败且有 alternate_hosts"
        CMP->>PL: "释放失败节点分配并转交 conductor 重试"
    end
```

图 3 基于 Placement AllocationCandidates 与乐观并发占位的两阶段调度完整时序

仔细观察图中第 4 步到第 7 步的读写分离设计，这其实和我们在数据库里处理分布式库存抢购非常相似：读候选（`GET /allocation_candidates`）可以大胆做多次筛选与排序，完全不锁表不污染账本；真正改变状态的写操作（`PUT /allocations/{vm_uuid}`）发生在调度器拍板选定主机之后、`nova-compute` 真正拉起虚拟机之前。

我们可以直接模拟 `nova-scheduler` 向 `placement-api` 发出的那条第一阶段查询请求，看看它究竟拿回了什么样的 JSON 载荷。

```bash
$ curl -s -H "X-Auth-Token: $OS_TOKEN" \
  -H "OpenStack-API-Version: placement 1.29" \
  "http://10.18.0.10:8778/allocation_candidates?resources=VCPU:8,MEMORY_MB:16384&required=HW_CPU_X86_AVX512,!COMPUTE_STATUS_DISABLED&limit=1000" \
  | python3 -m json.tool
{
  "allocation_requests": [
    {
      "allocations": {
        "7a1d8c22-4f9b-4e11-8c33-9b7a2d11e001": {
          "resources": {
            "MEMORY_MB": 16384,
            "VCPU": 8
          }
        }
      }
    }
  ],
  "provider_summaries": {
    "7a1d8c22-4f9b-4e11-8c33-9b7a2d11e001": {
      "resources": {
        "MEMORY_MB": {"capacity": 262144, "used": 114688},
        "VCPU": {"capacity": 120, "used": 40}
      },
      "traits": ["HW_CPU_X86_AVX512", "COMPUTE_NODE", "CUSTOM_TIER_GOLD"]
    }
  }
}
```

这段 JSON 输出里藏着三个线上排查时极易踩坑的关键点。

第一点是 `required=HW_CPU_X86_AVX512,!COMPUTE_STATUS_DISABLED` 里的感叹号语法（Placement 微版本 `1.22` 起支持）：它代表「必须具备 `AVX512` 且禁止存在 `COMPUTE_STATUS_DISABLED`」。如果线上某个 flavor 的 `extra_specs` 里误写了一个拼错的 Trait（比如 `CUSTOM_TIER_GLOD`），或者全部宿主机都缺少该 Trait，`allocation_requests` 就会直接返回空数组 `[]`，此时 `nova-scheduler` 日志里只会冷冷地打印一句 `Got no allocation candidates from the Placement API`，连具体哪个 Host Filter 的淘汰理由都不会出现——因为请求根本就没进第二阶段。

第二点是查询参数里的 `limit=1000`（对应 `nova.conf` 的 `[scheduler] max_placement_results`）：假设你的集群有两千台节点，而且恰好前一千个返回的主机都属于某个反亲和组里已经被占用的机器，那么当你没有开启随机打乱且 `limit` 偏小时，第二阶段的 `ServerGroupAntiAffinityFilter` 可能会把这一千台全过滤光，导致「明明还有一千台空闲主机却依然报 `No valid host`」。

第三点则是多请求组（Request Groups）与 `group_policy` 语义：当一台虚拟机同时挂着两块不同物理网络的 SR-IOV 网卡或带最小保证带宽的 Neutron 端口时，Nova 会把它们编成编号查询参数 `resources1=...&required1=...` 和 `resources2=...&required2=...`，并通过 `group_policy=isolate` 要求两个请求组必须落在不同的子提供者上，而 `group_policy=none` 则允许它们落进同一个提供者里——排障时若在日志里看到 `resources1`、`resources2` 返回空，一定要核对单个子提供者的余量是否足以拆开满足。

通过 Placement 第一阶段筛选的主机 UUID 随后进入 `nova-scheduler`（核心实现位于源码 `nova/scheduler/manager.py` 与 `nova/scheduler/filter_scheduler.py`），开始第二阶段的 Filter（硬过滤）与 Weigher（软打分）。

我们来看一份贴近真实生产环境的 `[filter_scheduler]` 配置片段：

```ini
[filter_scheduler]
enabled_filters = ComputeFilter,ComputeCapabilitiesFilter,ImagePropertiesFilter,ServerGroupAntiAffinityFilter,ServerGroupAffinityFilter,SameHostFilter,DifferentHostFilter,PciPassthroughFilter,NUMATopologyFilter,AggregateInstanceExtraSpecsFilter
available_filters = nova.scheduler.filters.all_filters
weight_classes = nova.scheduler.weights.all_weighers
ram_weight_multiplier = 1.0
cpu_weight_multiplier = 1.0
disk_weight_multiplier = 0.0
host_subset_size = 3
max_placement_results = 1000
```

注意看 `enabled_filters` 列表里已经不再把 `RamFilter`、`CoreFilter`、`DiskFilter` 当作主力了——因为在引入 Placement 之后，定量的 CPU、内存、磁盘容量检查已经在 SQL 层由 `AllocationCandidates` 高效完成了，现代 Nova 默认把精力留给 Placement 尚不直接表达的跨实例关系（`ServerGroupAntiAffinityFilter`、`SameHostFilter`）、PCI 直通精细匹配、NUMA 拓扑核对以及主机组元数据匹配。

另外，配置里的 `ram_weight_multiplier` 是一个极轻量却影响巨大的旋钮：默认正值 `1.0` 代表剩余内存越多的主机得分越高，调度取向是「打散摊薄（Spread）」，适合降低单机故障爆炸半径；如果出于省电或腾挪大规格空机碎片的目的，把 `ram_weight_multiplier` 改成 `-1.0`，调度取向就会立刻反转为「填满优先（Pack）」。而 `host_subset_size = 3` 的作用是让多个并发调度器不要永远盯着得分第一的那同一台主机蜂拥而上，而是从得分前三的主机里随机挑一台，配合下层的乐观并发锁大幅降低 HTTP `409` 冲突率。

不过还要留意一个容易忽略的顺序隐患：`enabled_filters` 的排列顺序决定了日志里最先暴露哪个淘汰原因。假设你把 `AggregateInstanceExtraSpecsFilter` 排在了最前面，并且不小心写错了一个聚合键，日志里就会显示所有主机都被聚合过滤器归零，你根本看不到后面 `NUMATopologyFilter` 是否其实也在淘汰主机；而真正排查 `No valid host` 时，将 `nova-scheduler` 临时调到 `DEBUG` 级别后抓到的真实过滤日志长下面这样：

```text
DEBUG nova.filters [req-4f1a9c2e ...] Starting with 3 host(s) get_filtered_objects
DEBUG nova.filters [req-4f1a9c2e ...] Filter ComputeFilter returned 2 host(s) get_filtered_objects
DEBUG nova.filters [req-4f1a9c2e ...] Filter ServerGroupAntiAffinityFilter returned 2 host(s)
DEBUG nova.filters [req-4f1a9c2e ...] Filter NUMATopologyFilter returned 0 hosts
INFO  nova.filters [req-4f1a9c2e ...] Filtering removed all hosts for the request with instance ID '8d1f4c09...'. Filter results: [('ComputeFilter', ['compute-01', 'compute-02']), ('NUMATopologyFilter', None)]
```

从这段过滤日志里，我们顺着 `req-4f1a9c2e` 这条贯穿全链路的 `request-id` 一眼就能抓到真凶：`ComputeFilter` 放过了 `compute-01` 和 `compute-02`（说明 `compute-03` 心跳已经 `down` 了），最终把候选集清零的是 `NUMATopologyFilter`，也就是说问题根本不是内存总量不够，而是单个 NUMA 节点的连续容量碎裂了。

不妨把这套逻辑代进具体数值再核对一遍：假设我们要创建一台 `8 vCPU / 16 GB 内存`、且声明了 `trait:CUSTOM_TIER_GOLD=required` 的实例，而三台宿主机分别处于不同状态：

- `compute-01`：物理 `32` 核（`reserved=2`，`cpu_ratio=4.0`，可分配 `120` 核，已用 `40` 核），内存 `256 GB`（`ratio=1.0`，已用 `192 GB`，剩 `64 GB`），Trait 含 `CUSTOM_TIER_GOLD`，状态 `up`。
- `compute-02`：物理 `32` 核（已用 `80` 核），内存 `256 GB`（已用 `248 GB`，剩 `8 GB`），Trait 含 `CUSTOM_TIER_GOLD`，状态 `up`。
- `compute-03`：物理 `32` 核（已用 `0` 核），内存 `256 GB`（已用 `0 GB`，剩 `256 GB`），Trait 含 `CUSTOM_TIER_GOLD`，不过 `nova-compute` 心跳超时处于 `down` 状态。

第一阶段在 Placement 执行时，`compute-02` 因为剩余内存只有 `8 GB < 16 GB` 被 SQL 直接淘汰；`compute-01` 和 `compute-03` 因为账面资源充足且具备 `CUSTOM_TIER_GOLD` 标签，同时进入 `allocation_requests`。第二阶段进入 `nova-scheduler` 后，`ComputeFilter` 立即淘汰了服务状态为 `down` 的 `compute-03`（除非它已经自动同步打了 `COMPUTE_STATUS_DISABLED`），最终只剩下 `compute-01` 通过过滤，Weigher 直接选定它。

说到 `ServerGroupAntiAffinityFilter`，线上还有一个极经典的边界情况值得提醒：如果业务建了一个严格的反亲和组（`anti-affinity`）并放了 `3` 台虚拟机，当集群只有 `3` 台计算节点时，此时你如果想把其中某一台主机进入维护腾空，或者在某台节点宕机后执行 `evacuate` 疏散，严格反亲和策略就会死死锁住调度器不让同一组的实例挤到另一台节点上，从而报错失败——因此除非确实要求「宁可停机绝不共置」，通常更推荐使用 `soft-anti-affinity`（尽力打散，紧急时刻允许落在一起保可用性）。

紧接着来到最关键的第 7 步——并发原子占位（Claim）：`nova-scheduler` 通过 `nova/scheduler/client/report.py` 带着刚才查到的 `provider_generation = 47`（自 Placement 微版本 `1.28` 起同样校验 `consumer_generation`）向 `placement-api` 发送 `PUT /allocations/<vm_uuid>`。

```http
PUT /allocations/8d1f4c09-6e2b-4d77-9a10-2b3c4d5e6f70 HTTP/1.1
OpenStack-API-Version: placement 1.29
Content-Type: application/json

{
  "allocations": {
    "7a1d8c22-4f9b-4e11-8c33-9b7a2d11e001": {
      "resources": {
        "VCPU": 8,
        "MEMORY_MB": 16384
      }
    }
  },
  "project_id": "a1b2c3d4e5f6...",
  "user_id": "f6e5d4c3b2a1...",
  "consumer_generation": null
}
```

请看清上面这段请求背后的并发护栏机制：Placement 数据库里维护着 `resource_providers.generation` 与 `consumers.generation` 两个单调递增的版本号，新创建实例的 `consumer_generation` 为 `null`（表示预期这个消费者尚不存在）。如果此刻有另一台调度器进程在 1 毫秒前抢先在同一台 `compute-01` 上成功占位，数据库事务就会在同一个原子提交里把 `compute-01` 的 `generation` 从 `47` 递增到 `48`；于是晚来 1 毫秒的请求就会在条件更新 `WHERE generation = 47` 上命中 `0` 行，被 Placement 果断拒绝并返回 HTTP `409 Conflict`。

**乐观并发锁加先占位后干活，正是 Placement 彻底杜绝「两个调度器同时把最后 1 核 CPU 承诺给两台虚拟机」的数学保障。**

不妨顺着一次真实的「十并发抢占同一台宿主机」推演，把 Placement 返回 `409 Conflict` 之后的完整重试闭环看清楚。假设十个批量创建请求在同一个毫秒同时通过 `GET /allocation_candidates` 查到 `compute-01` 当前的 `resource_providers.generation` 都是 `47`、且剩余资源足够，又因为打分规则相同而全部把 `compute-01` 排在第一位。紧接着，十个调度工作线程同时带着 `generation: 47`（以及新实例的 `consumer_generation: null`）向 `placement-api` 发起 `PUT /allocations/{vm_uuid}` 请求。

在 Placement 数据库事务内部，真正的并发闸门落在一句带版本条件的原子更新上：`UPDATE resource_providers SET generation = generation + 1 WHERE id = ? AND generation = 47`。十个事务并发到达时，InnoDB 行锁保证只有一个请求能命中这行记录、成功把 `generation` 递增至 `48`（同时校验扣减后总占用未超出 `(total - reserved) * allocation_ratio`）并收到 HTTP `204 No Content`；剩下的九个请求则全部在 `WHERE generation = 47` 条件上更新了 `0` 行，被 Placement 果断打回并返还 HTTP `409 Conflict`。

这里一定要把 `409 Conflict` 里两类截然不同的语义拆开看：响应体里若是 `placement.concurrent_update`，含义只是「你手里的 `generation` 版本号过时了，节点未必真的满员」；若是容量核对发现刚才那一单恰好把最后一点 `VCPU` 或 `MEMORY_MB` 吃光了，返回的错误则会直指库存不足（`Unable to allocate inventory`）。`nova-scheduler` 源码里的 `report.py` 客户端在接住 `409 Conflict` 后，并不会立刻向用户报错放弃，而是立即启动闭环重试：首先尝试同一批 `allocation_requests` 里的下一个候选主机（顺便更新对应的候选 `provider_generation`），当手头候选节点也撞完冲突或版本都已过期时，调度器就会再次发起 `GET /allocation_candidates` 拉取最新 `generation` 和剩余容量快照，直到占位成功返回 `204`、或者耗尽重试上限后才向 `super conductor` 抛出 `No valid host` / `MaxRetriesExceeded`。

理解了这个闭环之后，一条极为实用的性能调优结论就浮出水面了：线上批量扩容时日志里偶尔闪过少量 `409 Conflict`，恰恰说明乐观锁正在正常工作，完全不必惊慌；但如果 `409` 比例在高峰期飙高、创建耗时从两秒拉长到十几秒，盲目往控制节点加 `nova-scheduler` worker 进程反而会加剧碰撞。真正立竿见影的止血动作是检查 `ram_weight_multiplier` 与 `host_subset_size`——如果你开了「填满优先（Pack）」又把 `host_subset_size` 设成了 `1`，所有并发请求都会死磕同一台得分最高的主机制造无谓自踩；把 `host_subset_size` 适度调大到 `3` 至 `10`，让并发线程天然分散开去抢不同节点，`409` 冲突率立刻就能掉下去一个数量级。

不过，占位成功后如果 `nova-compute` 在第 10 步真的拉起虚拟机时撞上本地故障（比如镜像下载校验失败、Neutron 端口超时、宿主机磁盘写满）怎么办呢？

从 Queens 版本开始，`nova-scheduler` 除了返回首选主机外，还会顺手把排在后面的 `max_attempts - 1` 台备选主机装进 `alternate_hosts` 列表连同它们的 `allocation_request` 一起交给 `nova-conductor`。当首选 `nova-compute` 判定属于瞬时或节点局部错误并上报 `RescheduledException` 时，`nova-conductor` 不再需要重新打扰 `nova-scheduler`，直接释放旧节点分配并拿下一台备选主机重新尝试占位和启动；而如果是参数错误或环境确定性故障（比如镜像损坏），Nova 会直接抛 `BuildAbortException` 立即中止回滚，避免在三台节点上徒劳地各失败一遍。

为了方便你在排查时分清「到底哪一层该背锅」，我把两阶段调度加上 `nova-compute` 本地校验的三道关卡整理成了下面这张对比表。

| 调度与执行关卡 | 执行组件与代码入口 | 依赖的事实源 | 拦截的问题类型 | 典型报错信号 |
| :--- | :--- | :--- | :--- | :--- |
| 第一阶段：资源候选预筛 | `placement-api` SQL 查询（`GET /allocation_candidates`） | `placement` DB 的 `inventories`、`allocations`、`traits`、`provider_aggregates` | 数量不足、步长不符、Trait 不匹配、共享池已满 | `Got no allocation candidates from the Placement API` |
| 第二阶段：策略过滤与打分 | `nova-scheduler`（`filter_scheduler.py`） | 内存快照 + `nova_cell*` 服务心跳与 `ServerGroup` | 节点 `down`、反亲和性冲突、NUMA/PCI 细粒度约束、镜像架构不符 | `Filter <Name> returned 0 hosts`、`No valid host` |
| 第三阶段：原子占位与本地执行 | `placement-api` CAS + `nova-compute`（`manager.py`） | `generation` 版本号、本地 libvirt、Glance、Neutron、Cinder | 并发抢占冲突、镜像损坏、端口超时、本地盘或大页实际耗尽 | HTTP `409 Conflict`、`BuildAbortException`、`RescheduledException` |

这里还必须补充一句关键边界：`nova-scheduler` 看到的世界，本质上永远是几秒钟之前的快照。`nova-compute` 默认按 `update_resources_interval` 周期向 Placement 上报宿主机资源余量，实例的删除或变规也存在异步消息延迟；不过对于正常的创建并发，Placement 写入时的 `generation` 原子锁会替你守住不超卖的底线，而真正让人头疼的，是 `nova-compute` 层面绕开账本的物理变化或回滚失败，这一点我们会在第五节彻底扒开。

## 资源超分、Flavor 规格与高性能拓扑：为什么账面空闲不等于真的放得下

把两阶段调度的流水线跑通之后，线上马上会出现一类最让新人困惑的现象：节点明明还有几百 GB 物理内存或几十颗空闲物理核，可业务提交一个稍大一点的 `flavor` 时就是死活调度不上去；或者反过来，账面只剩一点空间，宿主机上的物理监控却显示 CPU 闲得发慌。

要解开这两个看似矛盾的现象，我们必须同时算清两本账：一本是超分比例与宿主机预留账，另一本是 Flavor `extra_specs` 与硬件拓扑碎片账。

先看超分比例（Allocation Ratio）。早期 OpenStack 默认把 `cpu_allocation_ratio` 设成极其激进的 `16.0`、把 `ram_allocation_ratio` 设成 `1.5`，而在 Train 与 Ussuri 之后的现代版本里，社区为了减少新集群盲目超卖引发事故，引入了 `initial_cpu_allocation_ratio`（默认值 `4.0`）、`initial_ram_allocation_ratio`（默认值 `1.0`）和 `initial_disk_allocation_ratio`（默认值 `1.0`）。

需要格外留意这个 `initial_` 前缀带来的行为改变：它只在某个 `nova-compute` 节点第一次向 Placement 登记 Inventory 时作为初始值写入数据库；一旦该记录已经存在于 `placement` 库中，以后哪怕你在 `nova.conf` 里把 `initial_ram_allocation_ratio` 从 `1.0` 改成 `1.5` 并重启 `nova-compute`，Placement 里的 `allocation_ratio` 也纹丝不动，你必须显式修改 `cpu_allocation_ratio` / `ram_allocation_ratio`（或者直接调用 `openstack resource provider inventory set`）才能覆盖既有账本。

超分的本质其实就是一场概率对赌——赌同一台宿主机上的几十台虚拟机不会在同一秒钟全部拉满资源。

对于 CPU 这种可压缩资源，适度超分（通用计算业务通常取 `4.0` 到 `8.0`）非常划算，即使高峰期短暂争抢，宿主机内核调度器也只是让客户机 vCPU 排队等待，表现为实例内部 `top` 或 `vmstat` 的 `st`（steal time）指标上涨（经验上持续超过 `5%` 就需要警惕延迟抖动）；但对于内存这种不可压缩资源，把 `ram_allocation_ratio` 超过 `1.0` 就会立刻把节点暴露在悬崖边缘——一旦多家客户机的真实工作集内存同时膨胀突破物理上限，宿主机内核要么疯狂抖动 swap（延迟雪崩），要么直接拉响 OOM Killer 把某个倒霉的 QEMU 进程一刀砍死。

更进一步，即便你把 `ram_allocation_ratio` 老老实实锁死在 `1.0`，线上依然有可能发生宿主机 OOM——原因在于你漏算了 `reserved_host_memory_mb`。每一台计算节点除了跑客户机内存之外，自身还要养着 Linux 内核与页面缓存、`ovs-vswitchd`（若走用户态或流表较重占用不小）、`nova-compute`、`libvirtd`，以及每一个 QEMU 进程本身的模拟器开销（往往每台虚拟机额外吃掉几十到几百 MB）；如果这台节点还是 Ceph 超融合混部节点，OSD 进程的 `osd_memory_target` 更是个吃内存大户。把这些固定底噪折算进 `reserved_host_memory_mb` 并真实写进 Placement 的 `MEMORY_MB.reserved`，才是守住物理内存不穿底的第一道防线。

再来看 `flavor` 的 `extra_specs`。很多运维习惯把 `flavor` 简单理解成「几核几 G 的套餐」，但在 Nova 的调度体系里，`flavor` 其实是连接用户产品语言与底层 Placement / Filter 调度语言的翻译字典。

```bash
$ openstack flavor show c8m32.numa-pin -f yaml
OS-FLV-DISABLED:disabled: false
disk: 100
id: c8m32.numa-pin
name: c8m32.numa-pin
properties:
  hw:cpu_policy: dedicated
  hw:cpu_thread_policy: require
  hw:mem_page_size: '2048'
  hw:numa_nodes: '1'
  trait:HW_CPU_X86_AVX512: required
  trait:CUSTOM_TIER_GOLD: required
  resources:PCPU: '8'
  resources:VCPU: '0'
ram: 32768
vcpus: 8
```

这段输出浓缩了现代高性能云主机规格的几乎所有核心开关。从 Train 版本起，Nova 引入了独立的 `PCPU`（Physical CPU，独占物理核）资源类，配合 `hw:cpu_policy=dedicated` 将虚拟机的 vCPU 一对一绑死到宿主机专属物理核上（同时把 `resources:VCPU` 置为 `0`，避免同时扣两份核账）；`hw:cpu_thread_policy=require` 要求这组独占核必须来自开启超线程（HT）的物理兄弟线程；`hw:mem_page_size=2048` 要求从宿主机的 `2 MB` 大页内存池里分配连续物理内存（此外还支持 `1048576` 即 `1 GB` 大页、`large` 或 `any`），把页表项数量骤降 `512` 倍以大幅提高 TLB 命中率；而 `hw:numa_nodes=1` 则强制所有这 `8` 颗独占核和 `32 GB` 大页内存必须落在同一个物理 NUMA 节点内，避免跨 QPI/UPI 总线访问内存带来约 `20%`–`30%` 的额外延迟。

你可以在一台已经被调度成功的虚拟机所在宿主机上，直接执行 `virsh dumpxml` 核对这些 `extra_specs` 是否真正翻译进了底层域配置里：

```bash
$ virsh dumpxml instance-000004a2 | grep -A 6 -E "<cputune>|<memoryBacking>"
  <memoryBacking>
    <hugepages>
      <page size='2048' unit='KiB' nodeset='0'/>
    </hugepages>
  </memoryBacking>
  <cputune>
    <vcpupin vcpu='0' cpuset='2'/>
    <vcpupin vcpu='1' cpuset='3'/>
    <emulatorpin cpuset='0-1'/>
  </cputune>
```

可以看到，`<hugepages>` 明确把 `2048 KiB` 大页钉在了 `nodeset='0'` 上，`<vcpupin>` 也把虚拟核一一绑定到了宿主机物理核 `2` 和 `3`，而 `<emulatorpin>` 则把 QEMU 模拟器自身线程圈在了宿主机预留的 `0-1` 核上，避免业务线程跟模拟器抢核抖动——这份 XML 就是上层抽象与底层现实之间的对照字典。

然而，这些极致性能特性在另一侧立刻制造出巨大的资源碎片（Fragmentation）代价。举个例子：假设一台双路宿主机共有 `2` 个 NUMA 节点、每个节点 `16` 颗物理核，现在 `NUMA-0` 上已经跑了一台占 `10` 核的独占实例（剩 `6` 核），`NUMA-1` 上也跑了一台占 `10` 核的独占实例（剩 `6` 核）。此时监控大盘显示整台主机还有 `12` 颗物理核空闲，完全装得下一台 `8` 核的新实例，但因为 `hw:numa_nodes=1` 不允许这 `8` 核跨节点劈成 `4 + 4`，调度器只能无情淘汰这台主机。关于超分比、NUMA 碎片和节点故障预留该如何做集群级容量建模，你可以进一步对照 [[SRE/CVM集群可靠性工程/06 容量与缩容——超分、资源碎片、故障预留和恢复空间|06 容量与缩容]]。

在排查「为什么创建被拒绝」时，还有两对概念必须在动笔查日志之前彻底撇清。

第一对是 `Host Aggregate`（主机组）与 `Availability Zone`（可用区，简称 AZ）：`Host Aggregate` 是面向运维的隐藏分组工具，给一组节点打上 `ssd=true`、`gpu=true` 或租户隔离标签后，配合 `AggregateInstanceExtraSpecsFilter` 或 Placement Aggregate 实现内部调度域切分；而 AZ 才是用户创建实例时显式传入 `--availability-zone` 的可见概念。线上最干净的做法通常是一组 AZ 一一对应一个聚合域，不过要注意同一个计算节点可以同时属于多个 `Host Aggregate`，却只能归属一个 AZ。

第二对是 `Quota exceeded`（配额超限）与 `No valid host`（无可用主机）：前者拦在 `nova-api` 入口层，说明这个租户的逻辑配额账本（instances、cores、ram）用光了；后者来自 `nova-scheduler` 与 Placement，说明哪怕租户还有十倍配额，底层物理资源账本或过滤条件也凑不出一台合格的宿主机。你可以用下面一条命令立刻验证是不是项目配额撞了顶：

```bash
$ openstack quota show <project-id> -c instances -c cores -c ram -f table
$ openstack limits show --project <project-id> --absolute | grep -E "Instances|Cores|RAM"
```

把 `quota show` 的总额和 `limits show --absolute` 里的已用值（`totalInstancesUsed`、`totalCoresUsed`、`totalRAMUsed`）放在一起对一眼，只要 `used + request > max`，连 `nova-scheduler` 的日志都不用翻，直接就是配额问题。

为了让你值班时能在两分钟内顺着报错定住大方向，我把从请求被拒到锁定根因的分诊路径画成了下面这张决策树。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    START["创建虚拟机失败"] --> Q{"报错信息是什么？"}
    Q -->|"Quota exceeded"| QUOTA["nova-api 层拦截<br/>核对 openstack quota show<br/>(项目配额而非物理资源)"]
    Q -->|"No valid host was found"| LOG["查 nova-scheduler DEBUG 日志<br/>(同一 request-id)"]
    LOG --> PLCHK{"是否打印 Got no allocation<br/>candidates？"}
    PLCHK -->|"是：第一阶段返回空"| P1["查 Placement 请求参数<br/>1. resources 总量/reserved/ratio/step_size<br/>2. required/forbidden Traits 拼写<br/>3. 节点是否被标 DISABLED 或未注册 RP"]
    PLCHK -->|"否：第二阶段被 Filter 清零"| P2["看最后返回 0 hosts 的 Filter<br/>1. ComputeFilter (心跳 down)<br/>2. AntiAffinity / Aggregate 约束<br/>3. NUMATopology / PciPassthrough 碎片"]
    Q -->|"HTTP 409 / Retry 耗尽"| RACE["查并发量与 Placement generation<br/>高频并发且重试成功属正常竞态"]
    Q -->|"状态 BUILDING 转 ERROR"| BUILD["查目标 nova-compute 与<br/>openstack server show fault<br/>(Neutron/Glance/Cinder/libvirt)"]

    classDef entry fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef gate fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef act fill:#44475a,stroke:#8be9fd,color:#f8f8f2

    class START entry
    class Q,PLCHK gate
    class QUOTA,LOG,P1,P2,RACE,BUILD act
```

图 4 创建实例失败与 `No valid host was found` 的分层分诊决策树

如上图所示，顺着 `request-id` 在 `nova-scheduler` 日志里先分辨 `Got no allocation candidates`（第一阶段 Placement SQL 就为空）还是 `Filter <Name> returned 0 hosts`（第二阶段被具体 Filter 清零），能立刻砍掉一半无效猜想，避免在「没有匹配的 Trait」时跑去猛查宿主机 `free -m`。

## 调度失败与幽灵占用：四类 Placement 账实不符的根因与对账实战

顺着上面的分诊树往下走，你很快就会碰上整个 OpenStack 运维里最阴险、也最容易让人误判为「集群资源不够该扩容了」的一类故障：Placement 账实不符。

前面我们已经说过，Placement 靠账本解耦了调度器对全集群宿主机的实时遍历，但世上从来没有免费的架构红利——代价就是账本里记录的数字永远有可能跟宿主机上的物理现实脱节，而更棘手的是，**Placement 账本本身是内部自洽的，任何只查 Placement 数据库的检查都绝对发现不了偏差，唯一能照出真相的办法是把账本跟现实世界对照起来看。**

账错对平台的影响其实分为三个由浅入深的层次：第一层是显性的「调度失败」，账本虚高导致明明有资源却报 `No valid host`，或者账本虚低导致调度成功但在 `nova-compute` 创建时当场爆内存；第二层是隐性的「负载倾斜」，某些节点的账本比实际偏高或偏低，调度器一直往错配低估的节点塞实例而不报错；第三层则是更长远的「容量误判」，容量规划和主机宕机故障预留（Fault Reserve）拿了一份虚高的账本做输入，要么让人误判该提前扩容花冤枉钱，要么让看似充足的灾备预留在真宕机疏散时当场失效。

把线上遇到过的所有 Placement 账错剥去表象后，本质上可以归结为四类根因，下面这张表把它们的偏差方向、自愈能力与排查入口做了完整归纳。

| 账错根因类别 | 账本与现实的偏差方向 | 能否自动恢复 | 核心取证对比 | 正确处置方向 |
| :--- | :--- | :--- | :--- | :--- |
| 未回收（幽灵占用） | 账本已用虚高（多记了不存在的实例） | 否（随时间累积） | `allocations` 里的 `consumer_uuid` 在 `nova` 库和迁移表中均已不存在或已硬删除 | 按状态核实后清理孤儿 allocation，并修补删除/OOM 中断根因 |
| 重复分配（迁移残留） | 临时或长期虚高（源目两端同时扣账） | 正常流程结束自愈，中断后永久残留 | 同一台已落定实例在源、目两个 RP 上都挂着分配记录（或遗留 migration UUID） | 核对 `migrations` 表状态与 libvirt 实例真实位置后清理废旧端 |
| 外部变更（绕过上报） | 不确定（清单总量或可用量与物理机脱节） | 否（需显式上报或重启触发） | Placement `inventory.total` 与宿主机 `nproc`、`free -m`、`HugePages_Total` 不符 | 修复配置并重启/触发 `nova-compute` 上报最新物理规格 |
| 计算偏差（配置误解） | 账本完全正确，只是不符合人工预期 | 否（属预期或配置问题） | 逐项核对 `total`、`reserved`、`allocation_ratio` 四个字段与 `initial_*` 语义 | 修正人工算账方式，或显式更新 `inventory` 的 `reserved`/`ratio` |

接下来我们走两段典型的线上排障推演，看一看「账多实际少（虚高）」和「账少实际多（虚低）与外部变更」各自在现场怎么抽丝剥茧。

第一段推演是「账本虚高持续累积」：某天值班接到告警，业务在 `compute-01` 所在的专属池里创建实例连续报 `No valid host`，调度日志指向所有节点都被 Placement 剔除。可是当你登录 `compute-01` 执行 `virsh list` 和 `free -m` 时，却发现宿主机上空荡荡地只跑着几台小虚拟机。

你顺手用 `openstack resource provider usage show` 一查，账本显示的已用内存居然比节点上所有在运行虚机规格之和多出了整整 `128 GB`。再往深翻历史日志，原来三周前节点遭遇过一次内存压力，OOM Killer 把正在执行删除清理流程的 `nova-compute` 进程杀掉了——虚拟机已经在 libvirt 和 `nova` 库里抹掉了，可它在 Placement 里的占位却永久残留了下来。

**遇到这类账本虚高时，重启 `nova-compute` 没有任何作用，因为数据性的残留只能用数据性的手段去对账和清理。**

第二段推演是「外部变更与计算偏差」：运维同事给 `compute-02` 线下热加了一组内存条（或者在内核启动参数里调大了 `HugePages_Total`），或者把 `nova.conf` 里的 `initial_ram_allocation_ratio` 从 `1.0` 调成了 `1.5`，却发现调度器死活不认新容量。前者属于绕过标准流程的外部变更，Placement 里的 `inventory.total` 停留在旧快照，必须触发 `nova-compute` 重新执行资源发现与上报（并对照 `virsh nodeinfo` 核实新 `total` 是否生效）；后者则属于典型的计算偏差——账本一点没坏，只是配置员误解了 `initial_*` 的一次性初始化语义，只需要直接通过 `inventory set` 覆盖 `allocation_ratio` 即可。

当然，在线上还要学会用时间分布和并发关系，快速区分**并发竞态引发的 409 重试**和**幽灵占用引发的真账错**。判据其实非常简单：如果失败只扎堆在批量创建高峰期、单个请求手动重试立刻成功、而且失败率随着并发度线性上升，这说明 Placement 的 `generation` 乐观锁正在忠实履行职责保护账本不被超分，应该调整 `host_subset_size` 或控制客户端并发而不是乱动账本；反之，如果业务低峰期单次创建也稳定失败、重试依然失败，且节点实际 running 虚机规格之和远小于 Placement `usages`，那多半就是幽灵占用实锤了。

除了查 `resource provider` 基础列表外，现代 Nova（Stein 之后内置并持续完善）还自带了两把极其趁手的对账瑞士军刀：`nova-manage placement audit`（清理「有账无虚机」的虚高）与 `nova-manage placement heal_allocations`（补齐「有虚机无账」的虚低，常见于老集群升级或异常中断后实例丢了分配记录）。

```bash
# 第一步：只读审计孤儿 allocation（--verbose 打印明细，不带 --delete 绝不修改账本）
$ nova-manage placement audit --verbose
Found 2 orphaned allocations across 1 resource provider(s):
  Provider: 7a1d8c22-4f9b-4e11-8c33-9b7a2d11e001 (compute-01)
    Consumer: 5e2a9f10-3b4c-4d21-8e00-112233445566  {'VCPU': 8, 'MEMORY_MB': 16384, 'DISK_GB': 100}  reason=instance_missing
    Consumer: 9c7d1e44-2a11-4f88-9012-aabbccddeeff  {'VCPU': 4, 'MEMORY_MB': 8192,  'DISK_GB': 40}   reason=migration_finished

# 第二步：反向检查是否存在「有运行虚机但缺失 Placement 占位」的虚低记录（仅 dry-run 演练）
$ nova-manage placement heal_allocations --dry-run --verbose

# 第三步：核对计算节点真实运行虚机与软删除保留期
$ openstack server list --all-projects --host compute-01 --long -c ID -c Status -c "Task State" -c Flavor
$ openstack server show 5e2a9f10-3b4c-4d21-8e00-112233445566
```

在执行这段审计输出里的任何清理动作之前，我必须给你敲响一记最重的安全警钟：**绝对不能仅仅因为「某个 `consumer_uuid` 在 `openstack server list` 里查不到名字」就动手删除它的 allocation。**

为什么呢？原因有两个：其一，当实例正在进行冷迁移、`resize` 或热迁移时，Nova 会把源端或目标端的临时占位挂在一个迁移记录 UUID（migration UUID）名下，这个 UUID 在 `instances` 表里根本查不到，只能去 `migrations` 表核对；其二，如果集群开启了软删除策略（`reclaim_instance_interval > 0`），刚删掉但还在后悔期里的实例处于 `SOFT_DELETED` 状态，它依然合法地保留着资源占用以便用户随时 `restore`。只有确认这个 UUID 既不是 `instances` 表里的活跃/软删除实例，也不是 `migrations` 表里未完结的迁移任务，才是真正可以清理的孤儿记录。

此外，在真正走完变更审批后，也建议优先使用 `nova-manage placement audit --delete`（按 Cell 或单台主机分批执行，绝不要一上来全集群一把清），清理前先导出当前 `allocations` JSON 快照留作回退依据，清理后重新执行一次只读核对并观察 `usage show` 是否精确回落到在运行虚机规格之和。

同样别忘了治标与治本分离：清掉两三条幽灵占用只花了五分钟，但真正该追问的是「为什么上次删除或迁移没释放干净」。如果排查历史日志发现是因为节点 OOM 把 `nova-compute` 杀掉了，那就要立刻给计算节点的 `nova-compute.service` 补上 `OOMScoreAdjust=-500` 的进程保护，并把对账任务固化成定期分片轮转的只读巡检脚本——高频创建销毁的测试环境建议每天轮转核对，低频核心集群至少每周全量扫一遍，一旦任意节点的「`total` 偏差」「`used` 偏差」或「孤儿 `consumer` 数」超过阈值，就自动输出带节点、资源维度、偏差量与疑似 UUID 的结构化告警清单。

为了把这一套跨服务对账与容量预留联动闭环固化下来，你可以参考下面这张闭环示意图，其中涉及跨 Nova、Placement、Neutron 和 Cinder 的创建排障实战也可以联动阅读 [[SRE/CVM集群可靠性工程/02 创建一台虚机——跨 Nova、Placement、Neutron、Cinder 的故障定位|02 创建一台虚机]]。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    SCHED["常规只读对账任务<br/>(按节点分片轮转)"] --> CMP["采集真实值<br/>instances + migrations + virsh/free"]
    SCHED --> PL["采集账本值<br/>inventories + usages + allocations"]
    CMP --> DIFF{"逐维度比对差值<br/>总量 / 已用 / 消费者有效性"}
    PL --> DIFF
    DIFF -->|"存在偏差"| TRIAGE["定类型与来源<br/>未回收 / 重复 / 外部变更 / 配置误解"]
    TRIAGE --> AUDIT["输出待确认偏差清单<br/>(人工审批 + 快照备份)"]
    AUDIT --> FIX["分批修复账本<br/>(audit --delete / 触发重新上报)"]
    FIX --> RECHECK["回读复核差值归零<br/>并修补上游中断根因"]
    DIFF -->|"账实一致"| CAP["输入容量规划与<br/>主机故障疏散预留模型"]

    classDef read fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef gate fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef act fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class SCHED,CMP,PL read
    class DIFF,TRIAGE gate
    class AUDIT,FIX act
    class RECHECK,CAP ok
```

图 5 Placement 资源账常态化分片对账与容量预留联动闭环

从上图中不难看出，账本对账绝不是一次性的救火动作，而是一项持续的可靠性基础设施——把隐性累积的幽灵偏差提前暴露成显性清单，比等到生产扩容被挡住或者主机宕机疏散失败才发现账本虚高，成本差了几个数量级。

需要交代的最后一条边界是：如果你所在环境的 Placement 同时被 Cinder 卷后端、Ironic 裸机或 Neutron 最小保证带宽消费，那么核对视野就不能再局限于 `nova_cell*` 数据库里的实例，而必须把对应消费方的 UUID 与 `project_id` 一起纳入排查范围，避免误伤其他服务的合法占位。

## 总结

在今天这篇文章中，我为你详细讲解了 OpenStack Nova 的组件边界演进、Placement 通用资源账模型、现代两阶段调度机制，以及四类 Placement 账实不符的根因与对账实战。

回顾整条推演主线，我们先从 Nova 剥离存储与网络、引入 `nova-conductor` 收敛数据库凭证、再独立出 `placement-api` 和 Cells v2 分片（以及 `cell0` 收容无主失败实例）的历史脉络切入，用 `ResourceProvider`、`Inventory`、`Allocation` 与 `Traits` 四个原语还原了嵌套硬件树、共享存储聚合池与自定义资源类的统一算账逻辑；随后顺着 `GET /allocation_candidates`、`FilterScheduler` 过滤日志、`PUT /allocations` 乐观并发 `generation` 锁以及 `alternate_hosts` 备选重试路径，拆解了两阶段调度如何兼顾高并发吞吐与数学级不超卖保障；最后结合超分、`reserved_host_memory_mb`、`PCPU`/大页/NUMA 碎片以及 `nova-manage placement audit` / `heal_allocations` 双向对账闭环，彻底回答了「明明有资源为什么却调度失败」这一高频生产难题。

归根结底，Nova 与 Placement 做的每一步拆分都在遵循同一条分布式系统定律：复杂性不会凭空消失，它只是从「每次调度全库遍历加事后重试」转移到了「维护一份高并发、可审计、需定期与物理现实核对的公共资源账本」。而在下一篇文章 [[云原生/OpenStack/05 实例生命周期与迁移实战|05 实例生命周期与迁移实战]] 中，我们将顺着已经创建出来的虚拟机继续往前走，深入剖析 `vm_state`、`task_state` 与 `power_state` 三态状态机，以及冷迁移、热迁移与主机宕机 `evacuate` 疏散在底层到底经历了什么。

## 参考资料

1. OpenStack Official Documentation, *Nova Architecture & Cells v2*: https://docs.openstack.org/nova/latest/admin/cells.html
2. OpenStack Official Documentation, *Nova Filter Scheduler & Placement Integration*: https://docs.openstack.org/nova/latest/admin/scheduling.html
3. OpenStack Official Documentation, *Placement Data Model & REST API Microversions*: https://docs.openstack.org/placement/latest/
4. OpenStack Official Documentation, *Nova API Microversion History*: https://docs.openstack.org/nova/latest/reference/api-microversions.html
5. OpenStack Official Documentation, *`nova-manage placement audit` & `heal_allocations`*: https://docs.openstack.org/nova/latest/cli/nova-manage.html
6. OpenStack Nova Source Code, `nova/scheduler/manager.py`, `nova/scheduler/filter_scheduler.py`, `nova/scheduler/client/report.py`, `nova/compute/manager.py` & `nova/virt/libvirt/driver.py`: https://opendev.org/openstack/nova
7. OpenStack Placement Source Code & Specs, *Consumer Generations & Nested Resource Providers*: https://opendev.org/openstack/placement
