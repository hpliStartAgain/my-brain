---
title: "08 Cinder 块存储——卷生命周期与 Ceph RBD 后端"
date: 2026-12-16
tags: [OpenStack, 存储引擎, 虚拟化, 高可用, 运维]
keywords: [Cinder, 块存储, Ceph, RBD, COW, os-brick, libvirt, volume type, QoS, 超分]
aliases: [Cinder块存储, Cinder与Ceph RBD]
---

# 08 Cinder 块存储——卷生命周期与 Ceph RBD 后端

**摘要：**

上一篇文章我们顺着虚拟网线讲透了 Neutron 的隔离、路由与安全组，但云平台上的虚拟机不仅要能通信，更要能把业务数据安全地留下来。本文沿着「本地盘局限 → Cinder 服务拆分 → 卷类型与调度模型 → 三方挂载协议与写时复制 → Ceph RBD 生产对接 → 两层账本联动排障」这条因果链，为你彻底拆解 OpenStack 块存储的核心实现。文章先从本地临时盘在迁移、可靠性和生命周期上的三重死结出发，说明为什么 Cinder 必须在 2012 年从 Nova 拆出，并给出了四问选型矩阵；随后剖析 `cinder-api`、`cinder-scheduler`、`cinder-volume` 与 `cinder-backup` 的协作机制、`tooz` 多活分布式锁，以及 `volume type` 如何充当租户与存储后端之间的翻译官；接着还原 `attach` 时 Nova、Cinder 与 Ceph 之间的 `connection_info`、libvirt XML 直连协议与 iSCSI 路径差异，深入剖析 4 MiB RBD 对象、镜像卷缓存、分层克隆拍平、最小权限密钥轮换与 QoS 消费端真相；最后落到卡卷处置安全门、超分容量算账、业务 IO 抖动时间轴对齐与 Cinder/Ceph 双层排障清单。

## 为什么块存储必须从 Nova 拆出来：本地盘的三重死结与存储版图定位

今天我和你分享的主题是：OpenStack 块存储服务 Cinder 的核心架构、卷的全生命周期机制，以及它在线上集群里最经典的搭档——Ceph RBD 后端的完整落地原理。

在 [[云原生/OpenStack/07 Neutron 进阶——VXLAN、DVR 与安全组|07 Neutron 进阶]] 中，我们已经把实例之间的网络通信、叠加封装、分布式路由和安全规则理顺了；接下来摆在面前的另一个底层命题同样决定着一朵云到底能不能承载核心业务，那就是实例的数据究竟应该存放在哪里，才能活得比虚拟机实例本身更久。

回到 2010 年 OpenStack 刚刚诞生的时候，虚拟机的磁盘设计其实朴素得几乎没有任何悬念：QEMU 在计算节点上打开一个本地镜像文件当作虚拟机的硬盘，虚拟机写盘就等价于宿主机进程直接写本地磁盘。

没有额外的存储守护进程，没有跨网络的存储协议，也没有让人头疼的分布式一致性，这套本地盘模型的读取延迟几乎贴着物理硬盘的极限走，所以很多早期从单机虚拟化转型过来的运维工程师都非常喜欢它。

不过，只要我们把这套模型放进成百上千台服务器构成的云平台里推演一遍，就会立刻撞上三颗绕不过去的定时炸弹：

- 第一颗雷是迁移被物理主机死死绑住：由于根盘与数据盘躺在计算节点的本地文件系统里，哪怕你想把一台虚拟机热迁移到相邻节点腾出物理机做维护，也必须先把几十甚至几百 GB 的磁盘数据顺着网络完整搬运一遍；一旦遇到冷迁移或者节点宕机，数据更是直接困死在原宿主机的磁盘里。
- 第二颗雷是数据可靠性触碰单机天花板：本地盘再怎么堆硬件，冗余上限也只是单台服务器内部的 RAID 阵列；只要主板、电源、背板或者整个机架出现故障，这台节点上的所有虚拟机连同上面的业务数据就会一起失联。
- 第三颗雷是生命周期彻底错位：云平台追求的是「计算实例可以随时销毁重建、弹性漂移」，可租户心里对业务数据的诉求恰恰相反——虚拟机实例可以不要，数据库表和用户文件绝对不能跟着一起蒸发光。

我们可以用一个最直观的生活比喻来锚定这层差异：本地临时盘就像你出差时拖在手边的随身行李，拿取东西确实最快，但每次换航班、换酒店都得拖着全部家当一起折腾，行李箱一丢人就彻底抓瞎；而块存储卷（Volume）更像是银行里的保险箱，箱子本身稳稳存放在银行的多重金库里，无论你去哪一家分行办业务，只需要凭钥匙打开挂载关系就能接着存取里面的财物。

回到规范的存储术语里，所谓云平台的块存储服务，就是把远端分布式存储池里的一段逻辑空间，抽象成一块能够独立于虚拟机存在、可随时挂载卸载的虚拟裸块设备。

其实早在 2011 年，OpenStack 社区就已经意识到本地盘的局限，Rackspace 把自家公有云的块存储经验贡献进了 Nova，形成了名为 `nova-volume` 的内嵌模块。

不过很快，两套完全异构的资源模型挤在同一个服务代码库里就变得极其别扭了。

计算调度关心的是 CPU 核心数、内存余量和 NUMA 拓扑，而存储调度关心的是剩余容量、介质类型（SSD 还是 HDD）与复制策略；计算的高可用取决于多宿主重调度，而存储的持久性依赖后端阵列与分布式集群。

更棘手的是配额计费口径和厂商扩展边界也被绑死在一起：商业存储厂商想接入一套新阵列驱动，居然要跟着 Nova 的计算代码发版节奏一起评审合并，升级一次块存储功能甚至要承担计算组件的代码回归风险。

于是到了 2012 年 9 月的 Folsom 版本，社区痛快地动了一次与 Quantum 拆分同步的架构手术，将 `nova-volume` 彻底剥离出来独立成为 Cinder 项目，给块存储留出了独立演进 API、多后端插件、快照、备份和 QoS 的空间。

不妨做一次反事实推演：假如块存储当年没有从 Nova 里拆出来，今天的云平台就会彻底沦为「计算绑定数据的重资产集群」——热迁移退化为跨机房数据搬运工程，单台物理机损坏立刻升级为业务数据事故，分布式全闪存与对象备份等存储创新更是连干净的插件接口都找不到。

**Cinder 从 Nova 里拆出来的本质，是把有状态的数据生命周期与可抛弃的计算生命周期彻底解耦。**

而在 Cinder 诞生后不久，欧洲核子研究组织（CERN）在 2013 年前后率先把 OpenStack 与 Ceph RBD（RADOS Block Device，RADOS 块设备）推到了 PB 级生产规模，此后整整十余年，「OpenStack + Ceph」几乎成了开源私有云最牢不可破的黄金组合（关于 Ceph 本身的 CRUSH、OSD 与 BlueStore 底层原理，建议结合 [[中间件/Ceph/00 专栏导览|Ceph 专栏]] 一起阅读）。

在展开 Cinder 内部组件之前，我们有必要先把块存储放进云计算三大存储形态的坐标轴里，明确它的适用边界。

| 存储形态 | 数据组织方式 | 典型访问协议与接口 | 消费语义特征 | OpenStack 与 Ceph 代表 |
| :--- | :--- | :--- | :--- | :--- |
| 块存储（Block） | 定长逻辑块与扇区 | `virtio-blk` / `virtio-scsi` / iSCSI / librbd | 假装裸硬盘，可分区格式化并引导系统，默认单挂载为主 | Cinder / Ceph RBD |
| 文件存储（File） | 目录树与 POSIX 文件 | NFS / CIFS / CephFS 挂载 | 多虚拟机并行共享读写同一目录树 | Manila / CephFS |
| 对象存储（Object） | 扁平桶与不可变对象 | HTTP REST API（Swift / S3） | 键值语义，无目录锁，天然跨广域网高并发分发 | Swift / Ceph RGW |

从上面这张对比表里不难看出，块存储最不可替代的杀手锏其实是一种「完美的兼容性伪装」：虚拟机里的 Linux 或 Windows 操作系统看到的就是 `/dev/vdb` 这样一块再普通不过的裸硬盘，完全不需要改一行应用代码，就能直接在这块盘上格式化 ext4 或 xfs、运行 MySQL 或 PostgreSQL、甚至把它作为根盘引导操作系统。

但这种兼容性的代价同样明确：传统文件系统假定自己独占底层块设备，所以块存储天然是面向单一消费者的语义；如果你硬要把同一块 ext4 格式化的卷通过 `multiattach` 同时挂给两台虚拟机一起读写，两端各自缓存的元数据很快就会把文件系统撕碎。需要多机共享目录请去找文件存储（Manila/CephFS），需要跨网络海量分发静态对象请去找对象存储（[[云原生/OpenStack/10 Swift 对象存储——环状数据结构与 Ceph RGW 对比|10 Swift 对象存储]]）。

同样地，即使在块存储和本地盘之间，Cinder 也不是所有场景的无脑首选，因为跨存储网络协议永远会比直写本机 NVMe 多出一跳延迟和抖动。

我在评估每一种业务数据集到底该放哪里时，通常会依次问清楚这四个问题：

1. 这份数据丢了能不能一键重建？完全不可重建的核心数据直接排除本地盘，进入 Cinder 卷与独立备份体系的讨论。
2. 虚拟机实例销毁后数据需不需要留下来？需要留存就必须走卷，明确随实例消亡的临时工作区则适合本地盘的零网络开销。
3. 业务是不是对毫秒甚至亚毫秒级延迟抖动极度敏感？极端敏感且数据可重建的缓存应选本地 NVMe，有状态且敏感的数据库则应选全闪存 Ceph SSD 池并接受网络一跳的物理预算。
4. 这份数据是不是需要被多台虚拟机同时共享读写？块存储天生的单一消费者语义并不擅长跨机共享，这类诉求应当转向 Manila 文件存储或对象存储。

在很多真实的线上集群里，最理性的架构反而是混合使用：操作系统根盘与数据库持久化数据盘走 Cinder Ceph 卷，而编译临时目录、Spark Shuffle 中间缓存或者可随时重新拉取的只读推理模型缓存则放进计算节点的本地 NVMe 临时盘，让每一份数据按「可重建性」和「延迟预算」各就各位。

这四个问题答完还摇摆不定的场景其实非常少，绝大多数看似纠结的存储选型，追到根子上往往只是第一问的业务损失容忍度还没对齐清楚。

## Cinder 四组件与卷类型翻译官：控制面编排、调度器与活跃多副本

确立了 Cinder 的存在意义之后，接下来我们拆开它的控制面，看看这个组件数量远比 Nova 精简的服务究竟是如何分工协作的。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    CLIENT["租户 CLI / Nova"] -->|"REST API v3"| API["cinder-api<br/>(校验、鉴权、写 DB、发异步消息)"]
    API <--> DB[("MariaDB<br/>volumes / snapshots / attachments")]
    API <--> MQ["RabbitMQ 消息队列"]
    SCHED["cinder-scheduler<br/>(Filter + Weigher 选后端)"] <--> MQ
    subgraph BACKENDS["存储接入层（按后端独立部署）"]
        VOL1["cinder-volume #1<br/>(backend: ceph-ssd)"]
        VOL2["cinder-volume #2<br/>(backend: ceph-hdd)"]
    end
    BK["cinder-backup<br/>(独立跨后端增量备份)"]
    MQ <--> VOL1
    MQ <--> VOL2
    MQ <--> BK
    VOL1 --> POOL1[("Ceph SSD 池<br/>volumes-ssd")]
    VOL2 --> POOL2[("Ceph HDD 池<br/>volumes")]
    BK --> OBJ[("独立对象存储<br/>Swift / Ceph 备份池 / S3")]

    classDef ctrl fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef worker fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef store fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class API,SCHED,DB,MQ ctrl
    class VOL1,VOL2,BK worker
    class POOL1,POOL2,OBJ store
```

图 1 Cinder 控制面四组件、消息队列编排与多存储后端的整体架构

如上图所示，Cinder 的四个核心进程职责划得非常干净，就像一家现代化仓储物流公司里的四个岗位：`cinder-api` 是前台接待处（对外提供 v3 REST API 并支持基于 `OpenStack-API-Version: volume 3.x` 请求头的微版本协商），`cinder-scheduler` 是调度中心，`cinder-volume` 是驻扎在各个仓库里的现场主管，而 `cinder-backup` 则是负责把货物定期运往异地档案馆的专车队。

它们之间的通信完全复用我们在 [[云原生/OpenStack/02 控制面三件套——MariaDB、RabbitMQ 与 Keystone|02 控制面三件套]] 里讲过的经典范式：API 收到创建卷请求后，先校验配额和权限，往 MariaDB 里插入一条状态为 `creating` 的记录，再往 RabbitMQ 丢进一条异步 RPC 消息就立刻给客户端返回 `202 Accepted`。

这种异步解耦让存储控制面在面对后端瞬时抖动时极具韧性，但也要求你在心智模型上先完成一次关键切换：API 返回成功绝对不代表后端存储已经把卷建好了，它只代表请求已经进入受理队列，判断事实的唯一依据永远是卷的状态字段与后端真实对象。

接下来我们看看调度中心 `cinder-scheduler` 是怎么干活的。熟悉 [[云原生/OpenStack/04 Nova 架构与调度——API、Scheduler 与资源模型|04 Nova 架构与调度]] 的你一定会觉得非常眼熟，它同样沿用了「过滤（Filter）+ 打分排序（Weigher）」的两段式流水线：

- `CapacityFilter` 会核对每个存储后端周期上报的剩余可用容量（以及超分折算后的账面可用空间），直接淘汰装不下这块新卷的后端。
- `CapabilitiesFilter` 会比对卷类型里声明的能力约束（例如 `volume_backend_name`、`multiattach`、是否支持快照或复制）与后端上报的能力字典，不匹配直接淘汰。
- `AvailabilityZoneFilter` 保证新卷落入请求指定的可用区，最后默认由 `CapacityWeigher` 给幸存者打分，倾向于把新卷派给剩余容量更大的后端，避免单一存储池被过早写爆。

不过，同样是「过滤加打分」，`cinder-scheduler` 跟 Nova Scheduler 之间却藏着三处非常关键的语义差异：第一是候选规模不同，Nova 要在几百上千台计算节点里挑一台，而 Cinder 面对的候选后端通常只有个位数存储池，调度频率低得多，但一旦选错，把 TB 级数据跨池搬家的撤销代价远高于迁移一台无状态虚机；第二是容量账本不同，存储后端普遍允许精简配置超分，`CapacityFilter` 看到的剩余空间往往是账面承诺数字而非裸盘真实空余；第三是失败收敛方式不同，Nova 调度失败往往可以直接重试，而 Cinder 在后端创建中途失败后卷会直接停留在 `error` 状态，因为底层存储池里可能已经留下了一半的残留元数据，需要人工或自动化脚本核查清理。

再把目光投向图里真正跟存储设备打交道的 `cinder-volume` 进程。

你可以注意到，在多后端环境里，`cinder-volume` 是按存储后端成组部署的：每接入一个新存储池或异构阵列（Ceph SSD、Ceph HDD、LVM、NFS 或商业全闪存），`cinder-volume` 内部就通过可插拔的 Driver 接口把标准操作（建卷、删卷、打快照、克隆、扩容）翻译成底层后端的私有指令。

这里有一项生产高可用设计需要交代清楚：早期的 `cinder-volume` 在同一个后端上只允许运行一个 Active 实例（依赖 Pacemaker/Keepalived 做主备倒换），防止两个进程并发操作同一个卷状态打架。

从 Ocata/Pike 版本起，Cinder 引入了基于 `cluster` 配置项和 `tooz` 分布式锁管理器（后端常接 etcd 或 Redis）的 Active-Active 模式，让多台控制节点上的 `cinder-volume` 可以同时接管同一个存储后端并发处理管理任务：

```ini
# /etc/cinder/cinder.conf（Active-Active 多活示例）
[DEFAULT]
cluster = ceph-prod-cluster

[coordination]
backend_url = etcd3gw://10.10.0.11:2379
```

有了 `cluster` 这个逻辑集群标识和 `tooz` 的协调锁，两台控制节点同时抢着删除或扩容同一块卷时就能有序串行化，不再依赖脆弱的 VIP 主备倒换；而且在查看服务健康状态时，你会看到同一后端名下并行挂着多条 `cinder-volume` 记录。

```bash
$ openstack volume service list
+------------------+----------------------------+------+---------+-------+----------------------------+
| Binary           | Host                       | Zone | Status  | State | Updated At                 |
+------------------+----------------------------+------+---------+-------+----------------------------+
| cinder-scheduler | ctrl-01                    | nova | enabled | up    | 2026-12-16T08:15:02.000000 |
| cinder-volume    | ceph-prod-cluster@rbd-hdd  | nova | enabled | up    | 2026-12-16T08:15:04.000000 |
| cinder-volume    | ceph-prod-cluster@rbd-ssd  | nova | enabled | up    | 2026-12-16T08:15:05.000000 |
| cinder-backup    | ctrl-02                    | nova | enabled | up    | 2026-12-16T08:15:01.000000 |
+------------------+----------------------------+------+---------+-------+----------------------------+
```

读懂这张表要养成盯紧 `State` 与 `Updated At` 两列的习惯：只要某个后端的 `cinder-volume` 进程假死或者连不上 RabbitMQ，`State` 就会变成 `down`，而它的心跳时间也会永远冻结在崩溃那一秒，连带导致 `cinder-scheduler` 手里看到的剩余容量变成一份过期的旧账。

无论主备还是多活，`cinder-volume` 都具备一个跟 Neutron L2 Agent 如出一辙的故障特征：**控制面停摆，数据面照常。**

哪怕某个后端的全部 `cinder-volume` 进程此刻都挂了，存量已经挂载在虚拟机里的数据库卷读写 IO 依然丝毫不受影响（下一节我们会看到数据面压根不经过它），真正受阻的只是新建、删除、快照、扩容这些管理动作，这也意味着你绝对不能指望靠业务读写报错来被动发现 `cinder-volume` 宕机。

讲完四个进程，我们还要揭开 Cinder 对象模型里最具设计智慧的那个抽象——Volume Type（卷类型）。

一张普通的卷记录本身其实非常简单，无非就是名字、大小（GiB）、状态和挂载关系；真正把租户侧的业务语言（比如「我要一块高性能数据库盘」）翻译成底层存储实现（比如「落进 Ceph 的 `volumes-ssd` 池并套上指定限速」）的翻译官，就是 `volume type` 及其上面挂载的 `extra_specs` 键值对。

```bash
# 创建一个指向 Ceph SSD 后端的卷类型，并禁用多挂载
$ openstack volume type create ceph-ssd \
  --property volume_backend_name=ceph-ssd \
  --property multiattach='<is> False'

$ openstack volume type show ceph-ssd -c name -c properties
+------------+----------------------------------------------------------+
| Field      | Value                                                    |
+------------+----------------------------------------------------------+
| name       | ceph-ssd                                                 |
| properties | multiattach='<is> False', volume_backend_name='ceph-ssd' |
+------------+----------------------------------------------------------+
```

上面命令里最核心的键就是 `volume_backend_name=ceph-ssd`，它就是 `cinder-scheduler` 与 `cinder.conf` 后端配置段之间的「接头暗号」：租户创建卷时只需选定 `ceph-ssd` 这个逻辑类型，根本无需知道机房里到底接的是哪家存储、叫什么 pool 名；而其他扩展键（如 `multiattach` 或厂商私有参数）则由调度器和驱动按各自语义解释执行。

需要注意的是，一个卷类型一旦面向租户开放使用，它的 `extra_specs` 语义就应该像线上 API 契约一样被严肃对待——随意改动既有卷类型的 `volume_backend_name` 或者限速属性，很容易在同一个类型名下制造出「老卷落旧池、新卷落新池」以及「同类型不同性能行为」的混乱局面。

至于第四个组件 `cinder-backup`，它的价值在于刻意站到了所有卷后端之外：它通过消息队列接单，把卷的数据按块切分压缩后写入独立的对象存储（Swift、独立的 Ceph 备份池或 S3 兼容存储），并天然支持基于变化块的增量备份，后续在讨论数据保护双轨制时我们会单独把它跟快照拉开对比。

值得一提的是，正因为 `cinder-backup` 不与任何特定块存储后端绑定，你在规划拓扑时可以把它灵活部署在独立的备份节点上，甚至按可用区分片拉起多个备份进程，避免灾备导出带宽挤爆生产存储网络，也防止生产控制节点故障时连备份通道一起失联。

## 一块卷的完整生命周期：三方挂载协议、COW 分层克隆与在线扩容

弄清了四个组件和卷类型，接下来我们顺着时间线，完整追踪一块 Cinder 卷从诞生、挂载、快照克隆、在线扩容到销毁的全过程。

一块卷刚出生时，在 OpenStack 里其实有四条完全不同的出身路径：创建空盘（empty，后端只登记空白空间，几乎瞬间完成）、从 Glance 镜像创建（启动盘 Boot from Volume，首次需要把镜像字节实打实写进卷里，耗时随镜像大小和格式转换线性上升）、从快照创建，以及从已有源卷克隆。

真正让块存储初学者觉得「有点绕」、同时也最值得我们逐跳看透的动作，是把一块处于 `available` 状态的卷挂载（`attach`）给一台运行中的虚拟机。因为这一次挂载，需要 Nova、Cinder 和 Ceph 三套独立的系统精密协作完成一次「访问权过户」。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant NC as "nova-compute (含 os-brick)"
    participant CA as "cinder-api"
    participant CV as "cinder-volume"
    participant CEPH as "Ceph 集群 (MON/OSD)"

    NC->>CA: "1. 创建 attachment 记录 (卷状态: available -> reserving)"
    CA->>CV: "2. 经 RabbitMQ 调用 initialize_connection"
    CV->>CEPH: "3. 校验 RBD 卷对象存在并组装访问元数据"
    CV-->>CA: "4. 返回 connection_info (driver=rbd, pool, name, auth)"
    CA-->>NC: "5. 下发 connection_info 与 attachment_id"
    NC->>CEPH: "6. os-brick / libvirt 注入 RBD secret 并令 QEMU 直连 OSD"
    NC->>CA: "7. 回调完成 attachment (卷状态: attaching -> in-use)"
```

图 2 Nova、Cinder 与 Ceph RBD 三方协作完成卷挂载（`attach`）与数据面直连的完整时序

如上图所示，这七步交互里藏着整套 Cinder 架构最精妙的一条底线设计：**Cinder 控制面自始至终只负责「撮合介绍与状态记账」，绝不经手虚拟机读写磁盘的任何一个业务字节。**

这跟 Neutron 里各 Agent 不参与存量数据包转发是完全同构的解耦哲学。我们可以直接看看第 4 步里 `cinder-volume` 返回给 `nova-compute` 的那份关键凭证 `connection_info`（以 Ceph RBD 后端为例）：

```json
{
  "driver_volume_type": "rbd",
  "data": {
    "name": "volumes/volume-9f2c8e1a-4b3d-4c11-9a22-112233445566",
    "hosts": ["10.10.1.11", "10.10.1.12", "10.10.1.13"],
    "ports": ["6789", "6789", "6789"],
    "cluster_name": "ceph",
    "auth_enabled": true,
    "auth_username": "cinder",
    "secret_type": "ceph",
    "secret_uuid": "a1b2c3d4-5566-7788-99aa-bbccddeeff00",
    "volume_id": "9f2c8e1a-4b3d-4c11-9a22-112233445566"
  }
}
```

拿到这份 JSON 之后，`nova-compute` 会调用 OpenStack 统一的存储连接库 `os-brick` 来对接后端；不过这里有一个经常被初学者搞混的底层差异值得点破。

在 `os-brick` 内部，无论后端接的是 Ceph、iSCSI、FC 还是 NVMe-oF，向上都暴露了统一且精炼的四方法契约：`connect_volume(connection_properties)`、`disconnect_volume(connection_properties, device_info)`、`extend_volume(connection_properties)` 与 `get_volume_paths(connection_properties)`。计算节点上的 `nova-compute` 无需理解各类存储协议的私有握手细节，全部委托给 `os-brick` 对应的 Connector 插件去完成。

在 Ceph RBD 场景下，`os-brick` 的 `RBDConnector` 默认根本不用在宿主机内核里挂载 `/dev/rbdX`（此时 `connect_volume` 主要校验配置并返回连接元数据），而是由 Nova 直接把这份 `connection_info` 翻译成下面这段 libvirt 磁盘 XML 塞进虚拟机进程。不过需要补一个例外场景：当 Glance 镜像转卷、卷备份导出（由 `cinder-volume` / `cinder-backup` 调用）或者显式启用内核态 `krbd`（`do_local_attach = True`）时，`RBDConnector` 依然会在宿主机调用 `rbd map` 生成 `/dev/rbdN` 与 `/dev/rbd/<pool>/<image>` 符号链接；此时卸载就必须先确认没有任何挂载点或活跃文件句柄占着设备，再执行 `rbd unmap`，否则内核会直接拒绝并报 `sysfs: cannot remove` 或 `device is busy`。

而在传统 iSCSI 或 FC 存储后端里，`connection_info` 下发的是 `target_portals`（IP 与端口 `3260`）、`target_iqns`、`target_luns`（或光纤 `target_wwn`、`initiator_target_map`）以及 CHAP 认证密码，`os-brick` 的 `ISCSIConnector` 或 `FibreChannelConnector` 就必须在计算节点操作系统内核里走完一套严谨的「发现 → 收敛 → 安全清理」三段式握手。

第一段是发现与多路径登录：对 iSCSI 来说，`os-brick` 调用 `iscsiadm -m node -T <iqn> -p <portal> --login` 逐一连上多个存储控制器 portal 并触发 SCSI 扫描；对 FC 来说，则向 `/sys/class/fc_host/host*/scan` 写入 `- - -` 触发光纤 Fabric 扫盘。此时同一块远端 LUN 会因为存在两条以上冗余链路而在宿主机上同时冒出多个 `/dev/sdX`（例如 `/dev/sdb` 和 `/dev/sdc`），Linux 内核依靠 SCSI Inquiry `0x83` 页返回的全球唯一标识符 `WWID` 来确认它们其实指向同一块物理卷。

第二段是路径收敛：在 `nova.conf` 的 `[libvirt]` 中开启 `volume_use_multipath = True`（以及 `cinder.conf` 的 `use_multipath_for_image_xfer = True`）后，`os-brick` 会协同守护进程 `multipathd` 把拥有相同 `WWID` 的多条 `/dev/sdX` 聚合成唯一的设备映射路径 `/dev/mapper/mpathX`（或 `/dev/disk/by-id/dm-uuid-mpath-<wwid>`），最终写进 libvirt XML 给 QEMU 使用的正是这个聚合后的逻辑设备。这样哪怕某台光纤交换机掉电或一条存储网卡断开，`multipathd` 也会在内核层自动把 IO 无缝切到另一条活跃路径，QEMU 进程几乎感知不到断盘。

```bash
# 查看 iSCSI 多会话与 DM-Multipath 路径聚合状态（仅只读排查）
$ multipath -ll 3600508b400105e210000900000490000
mpatha (3600508b400105e210000900000490000) dm-3 VENDOR,ARRAY
size=100G features='1 queue_if_no_path' hwhandler='0' wp=rw
|-+- policy='service-time 0' prio=50 status=active
| `- 2:0:0:1 sdb 8:16 active ready running
`-+- policy='service-time 0' prio=10 status=enabled
  `- 3:0:0:1 sdc 8:32 active ready running
```

看懂上面 `multipath -ll` 的输出就能秒破绝大多数 iSCSI/FC 挂载故障：最顶层是聚合后的 `mpatha`（`100G`）及其唯一 `WWID`，底下挂着主用（`status=active`，`prio=50` 的 `sdb`）和备用（`status=enabled`，`prio=10` 的 `sdc`）两条路径；需要特别提防的正是 `features='1 queue_if_no_path'` 这一行——当全部路径意外同时中断时，内核会把发往该卷的 IO 永久挂起排队而不立即报错，直接导致相关 QEMU 线程甚至宿主机 `multipath -f` 命令陷入不可中断的 `D` 状态。

第三段则是卸载时极其关键的残留设备安全清理：`os-brick` 的 `disconnect_volume` 必须严格按照逆序推进——先等 QEMU 释放 `/dev/mapper/mpatha`，再执行 `multipath -f <wwid>` 刷脏并移除聚合设备，随后依次向底层每条子路径的 `/sys/block/sdX/device/delete` 写入 `1` 把内核里的旧 SCSI 盘摘干净，最后才核对同一 `target_iqn` 下是否已无其他卷共用此会话，确认引用清零后才执行 `iscsiadm --logout`。如果某次故障中断在半路留下「后端已删 LUN、宿主机却还留着失效 `mpath` 或僵尸 `sdX`」的 `stale` 残留设备，后续阵列把同一个 LUN ID 复用分配给新卷时，轻则扫盘报 `I/O error`，重则错认容量甚至误写旧路径。

回到 Ceph RBD 场景，下面是 Nova 绕过内核块设备层、直接翻译下发给虚拟机进程的 libvirt 磁盘 XML：

```xml
<disk type='network' device='disk'>
  <driver name='qemu' type='raw' cache='writeback' discard='unmap'/>
  <auth username='cinder'>
    <secret type='ceph' uuid='a1b2c3d4-5566-7788-99aa-bbccddeeff00'/>
  </auth>
  <source protocol='rbd' name='volumes/volume-9f2c8e1a-4b3d-4c11-9a22-112233445566'>
    <host name='10.10.1.11' port='6789'/>
    <host name='10.10.1.12' port='6789'/>
    <host name='10.10.1.13' port='6789'/>
  </source>
  <target dev='vdb' bus='virtio'/>
</disk>
```

请留意上面 XML 里的 `type='network'` 和 `protocol='rbd'` 以及 `discard='unmap'` 三个细节：虚拟机启动后，是由用户态的 QEMU 进程直接加载 `librbd` 动态库，拿着 `secret_uuid` 对应的密钥，通过存储网络直连 Ceph Monitor 拿集群地图、直连 OSD 读写对象块；整个 IO 链路既绕过了 `cinder-volume`，也绕过了宿主机本地块设备层（关于 QEMU/`librbd` 读写的延迟拆解，你可以延伸参考 [[中间件/Ceph/07 RBD 块存储——快照、克隆与 Kubernetes CSI|Ceph RBD 块存储]]）；同时开启 `discard='unmap'` 允许虚拟机内部执行 `fstrim` 之后把空闲块真正归还给 Ceph 池回收，防止精简配置空间只涨不跌。

卸载（`detach`）则是挂载的严格逆序：必须先由 `nova-compute` 通知 QEMU 停止 IO 并从虚拟机里摘掉磁盘设备，确认放手之后再回调 Cinder 清理 `attachment` 记录，让卷状态从 `detaching` 回到 `available`。

线上排查「卷卸载失败」时，我们通常会先登上实例所在的计算节点执行 `virsh domblklist <instance-uuid>` 核对 QEMU 进程里是否依然挂载着 `vdb` 和对应的 `volumes/volume-<uuid>` 路径；很多时候卸载卡住并非 Cinder 数据库坏了，而是虚拟机内部有进程正占着文件系统没 `umount`、或者 Guest 操作系统卡死忽略了 ACPI PCI 热拔出请求。

这里一定要记住一条铁律：谁持有设备，谁先放手；如果顺序倒反了，先擦掉了 Cinder 账本却没断开计算节点上的活跃写入者，数据损坏的风险就会瞬间爆发。

顺带把卷的状态机梳理一遍：在 Cinder 的整个状态图里，只有 `available`（就绪待挂）和 `in-use`（正在使用）两个状态是健康的「稳态」，其余像 `creating`、`attaching`、`detaching`、`deleting` 全都是短暂的「过路态」，而 `error` 与 `error_deleting` 则是需要介入的异常态；值班巡检其实可以简化成一句话——把所有长期停留在过路态或异常态的卷揪出来，按时序图追查究竟卡在了哪一方的确认回调上。

接下来我们再看一块卷生命周期里最神奇的两项能力：快照（Snapshot）与克隆（Clone）。

为什么在 Ceph RBD 后端上，哪怕是一块 `1 TB` 的数据库卷，打一张快照或者从快照克隆出一块新卷几乎都只要一秒钟呢？你可以把快照想象成给一本正在持续书写的会计账本拍了一张照片：按快门那一瞬间根本不用抄写整本账本，只要把过去的页码冻结成只读，后续新修改的数字全部写进新空白页里；而克隆就是从这张只读照片出发派生出一本新账本，没改过的页依然直接翻旧账本里的原件，只有自己写入的新内容才落进自己名下的新页。

回到 Ceph RBD 的真实底层实现里，这就是经典的 COW（Copy-on-Write，写时复制）分层克隆机制。每一块 RBD 卷在 Ceph 的 `volumes` 存储池里都被切分成一串默认 `4 MiB`（`order=22`，即 `4,194,304` 字节）的 RADOS 对象（例如 `rbd_data.<id>.0000000000000000`），配合保存元数据的 `rbd_header.<id>` 和映射卷名的 `rbd_id.volume-<uuid>`；创建快照只是在元数据层打上一个只读版本标记，而从快照克隆新卷（RBD layering format 2）时，父快照必须先经过保护（`rbd snap protect`，防止父数据被误删导致所有子卷读取崩溃；注：Ceph Nautilus/Octopus 之后的 RBD v2 Clone API 允许在不显式 protect 的情况下创建依赖并通过回收延迟保护），子卷在刚诞生那一秒几乎零字节拷贝，实际写入数据时才会在子卷名下分配新的 4 MiB 对象。

不过，在使用快照和在线扩容时，有两条最容易踩坑的语义边界必须提前立好：

- 第一条边界是「崩溃一致性不等于应用一致性」：给 `in-use` 状态的卷打 RBD 快照，底层等价于在那一毫秒突然拔掉了虚拟机电源，内存里还没刷盘的数据库脏页与事务日志不会自动落盘；虽然有 InnoDB 等日志恢复机制的数据库大多能崩溃恢复，但对一致性要求极高的关键快照，最好在虚拟机里预装 `qemu-guest-agent` 并在镜像上声明 `hw_qemu_guest_agent=yes`，让平台先执行 `fsfreeze` 冻结文件系统刷出脏页再拍快照。
- 第二条边界是「块设备只能扩，绝对不能缩」：从 Pike/Queens 周期的 Cinder v3.42 微版本开始，Ceph RBD 已经全面支持对 `in-use` 挂载中的卷执行在线扩容（Nova 会收到 `os-extend_volume` 外部事件并实时通知 QEMU 刷新块设备尺寸），但所有后端一律不支持缩容，因为缩短逻辑设备容量意味着无条件截断末尾数据；此外，**Cinder 扩容改动的只是虚拟裸盘的物理边界，虚拟机内部的文件系统不会自己长高**，登录实例后还需要手动或通过工具执行扩展命令，`df -h` 里看到的容量才会真正变大。

下面这组命令就是把一块挂载中的 `100 GiB` 数据盘在线扩到 `200 GiB` 之后，完整走完「平台扩容 + 虚机内刷新分区与文件系统」的闭环操作：

```bash
# 1. 控制面发起在线扩容（需 Cinder v3.42+ 与支持在线扩容的后端）
$ openstack --os-volume-api-version 3.42 volume extend 9f2c8e1a-4b3d-4c11-9a22-112233445566 --new-size 200

# 2. 登录虚拟机核验块设备已识别新容量（200G），然后扩分区与文件系统
$ lsblk /dev/vdb
NAME    MAJ:MIN RM  SIZE RO TYPE MOUNTPOINT
vdb     253:16   0  200G  0 disk
└─vdb1  253:17   0  100G  0 part /data

$ sudo growpart /dev/vdb 1
$ sudo resize2fs /dev/vdb1        # 若为 XFS 文件系统则改用: sudo xfs_growfs /data
```

观察 `lsblk` 的输出就能秒懂为什么很多人会误报「扩容没生效」：最外层的 `vdb` 已经顺利长到了 `200G`，而里面的分区 `vdb1` 依然停在 `100G`，直到 `growpart` 拉长分区边界并由 `resize2fs` 或 `xfs_growfs` 通知文件系统拓展元数据结构，新加的 `100 GiB` 才真正可供数据库写入。同时别忘了在线扩容同样要经过 `cinder-scheduler` 的容量核算，在超分池里大批发起扩容跟批量建卷一样，必须先核对物理池真实余量。

不过，如果某次在线扩容之后你在虚拟机里敲 `lsblk /dev/vdb`，发现连最外层的 `vdb` 都死死停在旧的 `100G` 纹丝不动，那就说明问题根本不在客户机分区表，而是跨服务通知链在半路上断了。我们把 `volume extend` 在挂载态（`in-use`）下的完整跨服务握手链拆解成七步，你一下子就能看穿断点在哪：

1. `cinder-api` 收到 `POST /v3/{project}/volumes/{id}/action`（`os-extend` 请求，需 Cinder 微版本 `>= 3.42`）后，校验配额与容量余量，先把卷状态切到 `extending`。
2. `cinder-volume` 驱动向后端存储下发实际扩容指令。在 Ceph RBD 后端下，这等价于修改 `rbd_header` 元数据里的镜像逻辑尺寸（几乎瞬间完成，零数据拷贝）；在 iSCSI/FC 阵列侧则是扩展对应 LUN 容量。
3. 后端扩容成功后，`cinder-volume` 并不会立刻把数据库里的卷尺寸改完收工，而是读取 `cinder.conf` 的 `[nova]` 认证段，调用 Nova 的外部事件接口 `POST /v2.1/os-server-external-events`（需 Nova 微版本 `>= 2.51`）投递一条 `volume-extended` 事件。
4. 目标计算节点的 `nova-compute` 接到 `volume-extended` 后进入 `extend_volume()` 流程。如果走的是 iSCSI/FC 路径，`nova-compute` 会先调用 `os-brick` 的 `extend_volume()` 在宿主机上执行 `iscsiadm --rescan` 与 `multipathd resize map <wwid>` 刷新底层 `/dev/mapper/mpathX` 尺寸；如果走的是 libvirt 用户态直连 Ceph RBD，因为 QEMU 自己直连 OSD，这一步无需在宿主机重扫块设备。
5. `nova-compute` 随后调用 libvirt API `dom.blockResize(disk_dev, new_size_kb, flags=0)`（底层等价于 `virsh blockresize <domain> vdb --size 200G`），经 QMP 协议向正在运行的 QEMU 进程发送 `block_resize` 指令。
6. QEMU 刷新 `virtio-blk` / `virtio-scsi` 虚拟设备边界并向客户机注入配置变更中断，Linux 客户机内核触发重扫，此时在虚机 `dmesg` 里就能抓到 `vdb: detected capacity change from 107374182400 to 214748364800` 的日志。
7. 确认 `blockResize` 成功后，`nova-compute` 回调确认完成，Cinder 这才把 MariaDB `volumes.size` 正式更新为 `200` 并将卷状态从 `extending` 恢复为 `in-use`。

顺着这七步链路，线上最常碰到的三个「扩容失效」陷阱也就一清二楚了：第一，如果第 3 步因为 `cinder.conf` `[nova]` 认证错配投递失败，或者 `nova-compute` 执行第 5 步时报错超时，Ceph 后端其实已经扩到 `200 GiB` 了，但 QEMU 依然攥着旧尺寸 `100 GiB`；此时排查完根因确认后端已就绪后，可在计算节点用 `virsh blockresize <instance-uuid> vdb --size 200G` 手动触发 QEMU 刷新，避免盲目重复发 `extend`。第二，客户机若采用古老的 `IDE` 总线，QEMU 不支持在线 `blockresize`，必须关机重启或切回 `virtio`。第三，如果业务盘是整盘直接格式化（无分区表，即直接挂载 `/dev/vdb`），客户机里无需 `growpart`，直接运行 `resize2fs /dev/vdb` 或 `xfs_growfs <mountpoint>` 即可完成文件系统扩展。

## 对接 Ceph RBD 后端实战：最小权限、镜像卷缓存、QoS 与多后端分区

讲完卷的一生，我们正式切入生产里最硬核的实战环节：Cinder 对接 Ceph RBD 后端时，权限怎么划、配置文件怎么写、镜像卷缓存怎么提速、QoS 到底应该在哪一端执行，以及多后端池如何优雅共存。

第一关是 Ceph 客户端身份认证与最小权限边界。

很多新手搭测试环境时图省事，喜欢直接把 `osd 'allow *'` 甚至 `admin` keyring 塞给 Cinder 和计算节点，这在真实生产环境里绝对是一颗核弹级别的隐患。原因很残酷：**因为虚拟机读写 RBD 卷走的是 `QEMU/librbd` 直连 Ceph OSD 的路径，所以这份访问密钥注定不会只待在控制节点上，它必须通过 `libvirt secret` 分发到集群里每一台需要挂载卷的计算节点上。**

一旦某台计算节点被入侵，一份 `allow *` 密钥就能直接抹光整座 Ceph 集群里的所有池；所以我们在设计 Ceph 鉴权时，必须假设「密钥终将走出控制面」，严格按照 `pool` 级别划出最小权限边界（生产里更推荐为 Glance、Cinder 和 Cinder Backup 各自创建独立用户）：

```bash
# 为 Cinder 卷服务创建最小权限用户（仅限 volumes 与 vms 池读写，images 池只读）
$ ceph auth get-or-create client.cinder \
  mon 'profile rbd' \
  osd 'profile rbd pool=volumes, profile rbd pool=volumes-ssd, profile rbd pool=vms, profile rbd-read-only pool=images' \
  mgr 'profile rbd pool=volumes, profile rbd pool=volumes-ssd'

# 为 Glance 和备份服务单独隔离用户
$ ceph auth get-or-create client.glance \
  mon 'profile rbd' \
  osd 'profile rbd pool=images' \
  mgr 'profile rbd pool=images'

$ ceph auth get-or-create client.cinder-backup \
  mon 'profile rbd' \
  osd 'profile rbd pool=backups, profile rbd-read-only pool=volumes, profile rbd-read-only pool=volumes-ssd' \
  mgr 'profile rbd pool=backups'
```

仔细核对上面三条命令：`client.cinder` 对 `images` 池只有 `rbd-read-only` 权限，保证哪怕它被盗用也绝对删不掉全局母镜像池；而 `client.cinder-backup` 对业务卷池同样只读，只允许往独立的 `backups` 池写入数据。

把用户建好之后，计算节点上的 `libvirt` 还需要把 `client.cinder` 的密钥登记成一份由 UUID 索引的 Secret，否则前面 `nova.conf` 和磁盘 XML 里引用到的 `a1b2c3d4-5566-7788-99aa-bbccddeeff00` 就会直接报 `secret not found`：

```bash
# 在每台计算节点上注册 libvirt Ceph Secret（UUID 必须与 cinder.conf / nova.conf 一致）
$ cat > /tmp/secret.xml <<'EOF'
<secret ephemeral='no' private='no'>
  <uuid>a1b2c3d4-5566-7788-99aa-bbccddeeff00</uuid>
  <usage type='ceph'>
    <name>client.cinder secret</name>
  </usage>
</secret>
EOF
$ virsh secret-define --file /tmp/secret.xml
$ virsh secret-set-value --secret a1b2c3d4-5566-7788-99aa-bbccddeeff00 \
  --base64 "$(ceph auth get-key client.cinder)"
```

顺便提醒一句安全卫生与轮换纪律：上面的 `secret.xml` 只含 UUID 而不含明文密钥，真实密钥通过 `secret-set-value` 写入 libvirt 托管区后，务必定期把密钥轮换流程写进运维 SOP；因为一旦轮换 `client.cinder` 的 keyring，你需要同步刷新所有 `cinder-volume` 与每一台计算节点上的 `virsh secret-set-value`，否则后续新建或重启的虚拟机立刻会挂载失败。

接下来我们看一眼生产环境中非常典型的一份双后端（HDD 池 + SSD 池）`cinder.conf` 与配套 `nova.conf` 关键配置片段：

```ini
# /etc/cinder/cinder.conf
[DEFAULT]
enabled_backends = rbd-hdd,rbd-ssd
glance_api_version = 2

[rbd-hdd]
volume_driver = cinder.volume.drivers.rbd.RBDDriver
volume_backend_name = ceph-hdd
rbd_pool = volumes
rbd_user = cinder
rbd_secret_uuid = a1b2c3d4-5566-7788-99aa-bbccddeeff00
rbd_ceph_conf = /etc/ceph/ceph.conf
rbd_store_chunk_size = 4
rbd_max_clone_depth = 5
rbd_flatten_volume_from_snapshot = false
rbd_exclusive_cinder_pool = true
image_volume_cache_enabled = true
image_volume_cache_max_size_gb = 200
image_volume_cache_max_count = 50
reserved_percentage = 10
max_over_subscription_ratio = 2.0

[rbd-ssd]
volume_driver = cinder.volume.drivers.rbd.RBDDriver
volume_backend_name = ceph-ssd
rbd_pool = volumes-ssd
rbd_user = cinder
rbd_secret_uuid = a1b2c3d4-5566-7788-99aa-bbccddeeff00
rbd_ceph_conf = /etc/ceph/ceph.conf
rbd_max_clone_depth = 5
rbd_exclusive_cinder_pool = true
reserved_percentage = 15
max_over_subscription_ratio = 1.5
```

```ini
# 计算节点 /etc/nova/nova.conf（配合 libvirt 直连 RBD 与 virsh secret）
[libvirt]
images_type = rbd
images_rbd_pool = vms
images_rbd_ceph_conf = /etc/ceph/ceph.conf
rbd_user = cinder
rbd_secret_uuid = a1b2c3d4-5566-7788-99aa-bbccddeeff00
```

这段配置里藏着好几个在生产排障中极其值钱的旋钮，我们挑最核心的三个展开讲透。

第一个旋钮是 `rbd_exclusive_cinder_pool = true` 和精确拼写 `max_over_subscription_ratio`（注意 `over` 与 `subscription` 之间有下划线）：打开独占池开关之后，Cinder RBD 驱动可以直接按该 pool 的精简配置统计上报准确已分配容量，避免为了算账去慢速遍历整个池里的无关对象。

第二个旋钮是 `image_volume_cache_enabled = true` 与 `rbd_max_clone_depth = 5`，它正是大批虚拟机并发「从镜像创建系统盘」时把耗时从分钟级压到秒级的秘密武器，我用下面这张分层结构图帮你把这条克隆链条一次看穿。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    GLANCE["Glance images 池<br/>ubuntu-24.04 (raw 母镜像)"] -->|"第 1 块卷：拷贝或直克隆并缓存"| CACHE["Cinder 缓存母卷<br/>image-cache (volumes 池)"]
    CACHE -->|"受保护快照 snap@cache"| V1["业务卷 A<br/>(深度 1，COW 秒级派生)"]
    CACHE -->|"受保护快照 snap@cache"| V2["业务卷 B<br/>(深度 1，COW 秒级派生)"]
    V1 -->|"快照 + 派生"| V3["克隆卷 C<br/>(深度 2)"]
    V3 -.->|"深度超过 rbd_max_clone_depth=5"| FLAT["后台自动 flatten 拍平<br/>拷贝父对象，切断穿透链"]

    classDef src fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef clone fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef flat fill:#44475a,stroke:#ff79c6,color:#f8f8f2

    class GLANCE,CACHE src
    class V1,V2,V3 clone
    class FLAT flat
```

图 3 Ceph RBD 镜像卷缓存、分层克隆链条与超过 `rbd_max_clone_depth` 后的拍平机制

从上图中不难看出，镜像卷缓存就像是把「第一次拉取 Glance 镜像并转成 raw 格式」的全款开销只付一次，后续几十上百台同镜像实例统统只需付「创建分层克隆元数据」的首付；但分层克隆也不是免费的午餐，如果一份数据被反复快照派生形成 7、8 层克隆链，读一个没修改过的 4 MiB 数据块就要层层穿透追溯父镜像，延迟明显放大，而且父快照一直被子卷引用无法回收。

因此，`rbd_max_clone_depth = 5` 正是用来兜住读取放大与依赖链失控的安全阀：一旦克隆链超过 5 层，Cinder 就会触发一次 `flatten`（拍平）操作，实打实地把父镜像依赖的数据块拷贝一份进当前子卷并彻底斩断 `parent` 关系。我们在日常查验克隆链和真实空间时，最顺手的命令组合就是 `rbd info`、`rbd children` 和 `rbd du`：

```bash
$ rbd info volumes/volume-9f2c8e1a-4b3d-4c11-9a22-112233445566
rbd image 'volume-9f2c8e1a-4b3d-4c11-9a22-112233445566':
    size 100 GiB in 25600 objects
    order 22 (4 MiB objects)
    format: 2
    parent: images/b81c44a0-2f11-4d99-a1b2-998877665544@snap

$ rbd du volumes/volume-9f2c8e1a-4b3d-4c11-9a22-112233445566
NAME                                          PROVISIONED  USED
volume-9f2c8e1a-4b3d-4c11-9a22-112233445566       100 GiB  6.4 GiB
```

请重点看清 `rbd info` 里的 `parent:` 和 `rbd du` 里的 `PROVISIONED` 与 `USED` 两列数字：这块逻辑上标称 `100 GiB`（共 `25,600` 个 4 MiB 对象）的卷，因为直接分层克隆自 `images` 池的只读母快照且只写入了少量增量业务数据，它在 Ceph 池里实际独占的物理字节其实只有 `6.4 GiB`。

如果你怀疑某张母镜像删不掉、或者某个子卷穿透读太多导致延迟升高，可以顺手补两条命令把依赖链摸得一清二楚：

```bash
# 查看某个母镜像快照究竟被多少子卷依赖引用
$ rbd children images/b81c44a0-2f11-4d99-a1b2-998877665544@snap
volumes/volume-9f2c8e1a-4b3d-4c11-9a22-112233445566

# 必要时手动拍平某块子卷，切断它对父快照的穿透依赖（会触发全量对象拷贝 IO）
$ rbd flatten volumes/volume-9f2c8e1a-4b3d-4c11-9a22-112233445566
```

这里顺带提醒一句性能评估的常见误区：刚克隆出来的空壳卷因为数据大多命中母镜像热点缓存且实际写入极少，用 `fio` 跑出来的随机读 IOPS 往往漂亮得失真；真想测出某个 Ceph 池的稳态性能基线，必须在卷被充分「写实化」或者 `flatten` 拍平之后再做压测，拿到的延迟 P99 数字才有参考价值。

第三个要彻底讲清的是多后端池映射与新后端上线纪律。Cinder 和 Ceph 在分层上极其克制：Ceph 靠 CRUSH 规则决定 `volumes-ssd` 落进全闪存 OSD、`volumes` 落进机械盘 OSD，而 Cinder 只认 `rbd_pool` 这一个字符串，靠两组 `cinder-volume` 配合两个 `volume type`（如 `high-iops` 映射 `ceph-ssd`、`standard` 映射 `ceph-hdd`）把两者优雅衔接起来；上线新后端时务必遵守「先配 `cinder.conf` 并重启确认 `openstack volume service list` 里 `up` 且容量上报正常 → 再创建 `volume type` → 最后拿测试卷走通创建、挂载、写入、删除闭环才向租户开放」的严格顺序，绝不要先把类型建出来让租户撞一鼻子 `error` 灰。

聊完多后端，接下来必须把「吵闹邻居」问题关进笼子——那就是 Cinder 的 QoS（Quality of Service，服务质量）限速机制。

```bash
# 定义 QoS 规格并关联到高性能 SSD 卷类型，由前端 libvirt/QEMU 强制执行限速
$ openstack volume qos create db-limit \
  --consumer front-end \
  --property total_bytes_sec=209715200 \
  --property total_iops_sec=3000

$ openstack volume qos associate db-limit ceph-ssd
```

这里必须纠正一个在线上配置中极其容易踩空的历史盲区：Cinder 的 `--consumer` 选 `front-end` 还是 `back-end`，在 Ceph RBD 场景下差别极大。

很多老文档随手写着「Ceph 支持后端限速，直接用 `--consumer back-end`」，其实在经典 OpenStack 版本的 Cinder `RBDDriver` 里，`back-end` QoS 长期以来并不会被 RBD 驱动原生透传执行，写上去往往只会变成一条静默无效的元数据；相反，`--consumer front-end` 会让 Nova 在生成虚拟机 libvirt XML 时自动注入 `<iotune>` 节点，直接由宿主机 QEMU 进程精准掐住每块虚拟盘的 `total_bytes_sec`（这里为 `200 MiB/s`）与 `total_iops_sec`（`3000`），通用性和确定性高得多（较新版本若改用 Ceph 原生的 `rbd_qos_*` 镜像元数据限速，也必须在测试卷上用 `fio` 跑出实际封顶曲线才算验收通过）。

同时还要记住两条关于 QoS 与多后端演进的边界：第一，修改已绑定 QoS 规格的参数不会自动刷新已经在运行中的存量老卷，必须通过 `retype` 或卸载重挂让 libvirt 重新加载 `<iotune>`；第二，Cinder 多后端之间刻意不做「自动冷热数据晋升分层」，因为把 TB 级数据静默搬迁进 SSD 池很容易引发计划外的存储 IO 风暴。

自动化的工具负责提供搬家机制，但决定什么时候搬家，永远应该握在运维人员规划的变更窗口手里。

在多后端混合部署时，我也建议尽量保持克制：每多接入一个异构后端，就意味着多出一组要盯心跳的 `cinder-volume`、一套独立的容量账本和一类全新的故障演练脚本；如果团队运维人力有限，先把 Ceph 这一套统一存储的 SSD/HDD 两级池做深做稳，远比同时铺开四五种存储后端更有韧性。

## 数据保护与两层账本排障：卡卷手术、超分算账与 Ceph 联动诊断

把 Ceph RBD 后端跑稳之后，日常运维里最考验真功夫的其实是三件事：分清快照与备份的保护边界、在卷卡死时安全动刀而不制造双写损坏，以及管住精简配置超分并联合 Ceph 查清两层账本的每一笔差额。

我们先用一张 RPO/RTO 定位图，彻底厘清「快照不是备份」这条块存储第一铁律。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    VOL["业务卷 (Ceph 生产池)"] -->|"秒级 COW 快照<br/>同池同故障域"| SNAP["RBD 快照<br/>防误删/升级秒级回滚<br/>(RTO 秒级 / 不抗集群灾难)"]
    VOL -->|"cinder-backup 增量分块<br/>跨系统导出"| BK["独立备份存储<br/>异构集群 / 对象存储 / S3<br/>(RTO 分钟-小时级 / 抗池级灾难)"]

    classDef src fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef snap fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef bk fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class VOL src
    class SNAP snap
    class BK bk
```

图 4 快照（同故障域快速回滚）与备份（跨故障域独立副本）的双轨数据保护模型

如上图所示，快照和源卷死死绑在同一个 Ceph 存储池、同一套 CRUSH 故障域甚至同一批 OSD 上，它能给你提供变更升级前「一秒拍下、一秒回退」的极低 RTO，却绝对扛不住集群误删池、软件 Bug 或机房级灾难；而 `cinder-backup` 把变化块导出到完全独立的对象存储或另一座 Ceph 集群，虽然恢复需要耗费分钟到小时级的时间，却是灾后重建的最后一道救命底线。

而且在快照运维中还藏着一个高频工单：「我明明把一块 500 GB 的卷删掉了，怎么 Ceph 池的已用空间一点都没降？」根因几乎总是因为这块卷底下还挂着历史快照或子克隆——活数据删了，被快照冻结的旧 4 MiB 对象依然一个不能释放，必须先用 `rbd du` 和 `rbd children` 核对引用关系并按规清理过期快照（关于生产备份校验与恢复演练的细则，可参见 [[中间件/Ceph/16 RBD 快照、克隆、备份及恢复验证|RBD 快照、克隆、备份及恢复验证]]）。

对于 `cinder-backup` 的增量备份机制，还要补上一笔容易算漏的恢复时间账：每日只上传变化块确实让 `2 TB` 大卷的日常备份变得非常轻盈，但如果一条增量链连续拉了 30 天甚至 90 天不重新做全量基准，一旦真需要灾后恢复，系统就得顺着整条增量链逐个拉取合并，RTO 会成倍拉长，而且中间任何一块增量对象损坏都会导致后面的备份链全部作废；所以生产备份策略一定要定期做全量滚动（例如每周一次全量、每日增量），同时把「每月随机抽一块备份恢复到测试卷并校验文件完整性」写进固定日程，没经过恢复演练的备份本质上只是自我安慰。

遇到后端退役或调整介质级别时，我们还会用到 `retype`（改型）和 `migration`（迁移）：如果新卷类型只改动了 QoS 等元数据而没有变更 `volume_backend_name`，`retype` 只是瞬间完成的元数据操作；一旦目标类型指向了另一个存储池，它就会退化成实打实逐字节拷贝的数据迁移（一块 `1 TB` 的卷在万兆网络下即使跑满吞吐也得以十几到二十分钟计，期间还得叠加元数据同步与源端清理开销）。

```bash
# 将一块已卸载的业务卷从 HDD 卷类型迁移改型到 SSD 卷类型
$ openstack volume set --retype-policy on-demand --type ceph-ssd 9f2c8e1a-4b3d-4c11-9a22-112233445566
```

上面命令里的 `--retype-policy on-demand` 明确授权 Cinder 在检测到需要跨后端搬迁时启动数据拷贝；线上操作原则非常简单：绝大多数情况先将卷 `detach` 离线，排入计划维护窗口分批迁移，千万别指望故障突发时临时靠在线迁移救数据。

接下来我们看块存储值班室里最高频的棘手状况——卷卡死在 `attaching`、`detaching` 或 `deleting` 等中间过渡态。

由于第 3 节讲过的三方状态机每一步都强依赖 Nova、消息队列、Cinder 和 Ceph 的闭环确认，只要其中任意一环断链（譬如计算节点突然失联、RabbitMQ 丢了确认消息、后端 OSD 慢盘导致 RPC 超时），这块卷就会永远悬停在中间态里，既挂不上新机器也删不掉。

面对卡卷，新手最危险的本能是顺手敲下一条 `reset-state` 把状态强改回 `available`，殊不知这只改了 MariaDB 里的账本数字，完全没有碰后端 Ceph 对象或计算节点上可能依然活着的 QEMU 句柄；为此我画了一张严格的处置安全门流程图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    STUCK["卷卡在 attaching / detaching / deleting"] --> D1["1. openstack volume show<br/>查 attachment 与所属计算节点"]
    D1 --> D2["2. 查 cinder-volume 日志<br/>判断是后端超时还是 RPC 丢失"]
    D2 --> D3["3. 查目标计算节点与 nova-compute<br/>核对 QEMU 进程是否仍持有该卷"]
    D3 --> D4["4. 查 Ceph 层 rbd status<br/>确认是否仍有活跃 watcher"]
    D4 --> GATE{"确认实物已放手<br/>且无活跃 QEMU 写入？"}
    GATE -->|"否 (仍有写入或节点状态不明)"| STOP["禁止强改状态!<br/>先恢复节点 / 确认关机断链后再处置"]
    GATE -->|"是 (操作实际完成或僵尸节点已隔离)"| ACT["按需执行 reset-state 或 force-detach<br/>随后二次核对账实一致"]

    classDef warn fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef step fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class STUCK,STOP warn
    class D1,D2,D3,D4,GATE step
    class ACT ok
```

图 5 卡卷处置前四步诊断与 `reset-state` / `force-detach` 安全门控流程

从上图中不难看出，`rbd status` 是判断「这块 Ceph 卷到底还有没有虚拟机抓着它」的铁证：

```bash
$ rbd status volumes/volume-9f2c8e1a-4b3d-4c11-9a22-112233445566
Watchers:
    watcher=10.10.2.21:0/3910421872 client.412891 cookie=18446462598732840961
```

只要上面输出里还能看到 `watcher=10.10.2.21:...` 这行字，就证明 `10.10.2.21` 这台计算节点上的某个进程依然与该 RBD 镜像保持着活跃连接。

> [!warning] 注意：强行 `reset-state` 或 `force-detach` 引发双写毁盘的风险
> 如果此时你不管不顾直接执行 `cinder force-detach` 或 `openstack volume set --state available`，紧接着把这块卷重新挂给了另一台健康虚机，而原先 `10.10.2.21` 上的老虚机其实还活着且正在继续刷脏页，两台机器就会在完全不知情的情况下同时改写同一套 ext4/xfs 元数据，短短几秒之内就能把整个业务文件系统彻底毁掉。**在确认活跃 watcher 清零且原宿主隔离完成之前，任何只改数据库账本的强制命令都必须严厉禁止。**

讲完卡卷处置，再来看线上另一颗极具杀伤力的定时炸弹——精简配置与容量超分（Oversubscription）。

因为 Ceph RBD 是精简配置的，一块 `1 TB` 的卷在写入前几乎不耗费物理磁盘，于是我们在前面 `cinder.conf` 里可以通过 `max_over_subscription_ratio = 2.0` 允许一个物理可用 `10 TB` 的池对外承诺出 `20 TB` 的逻辑卷空间；这跟航空公司的超售机制几乎一模一样，平时只要不是所有乘客同时登机就相安无事。

但存储超售与航空超售的惨烈区别在于失效模式：航班超售大不了赔钱改签下一班，而 Ceph 存储池的物理容量一旦真正触及 `full` 阈值，**结果绝不是优雅降级，而是所有正在运行的数据库卷同时遭遇写入报错、OSD 拒绝新 IO，严重时连删快照清理空间都会卡住。**

因此管理超分容量时绝对不能只盯着 Cinder 的账面剩余（尤其要时刻警惕 `cinder-volume` 进程假死后，Scheduler 读到的是一份冻结的陈旧账本，仍旧不断往已快写满的池里派发新卷），必须把 Ceph 侧的真实物理水位（`ceph df` 建议 `80%` 预警、`85%–90%` 严重告警）和真实写入增速（即精简配置的「兑现速度」）纳入核心大盘。

我们平时对账时，通常会把 `cinder get-pools --detail` 和 `ceph df` 放在同一个终端屏里上下比对：

```bash
$ cinder get-pools --detail | grep -E "name|total_capacity_gb|free_capacity_gb|provisioned_capacity_gb|max_over_subscription_ratio"
| name                         | ceph-prod-cluster@rbd-hdd#ceph-hdd |
| total_capacity_gb            | 40960.0                            |
| free_capacity_gb             | 24576.0                            |
| provisioned_capacity_gb      | 32768.0                            |
| max_over_subscription_ratio  | 2.0                                |

$ ceph df | grep -E "POOL|volumes"
POOL         ID  PGS   STORED   OBJECTS  USED     %USED  MAX AVAIL
volumes       2  128   11 TiB   2.9 M    33 TiB   68.4%   15 TiB
```

对照这两段数字，超分世界的全貌一目了然：在 Cinder 的账面上，这个 `40 TiB` 的 `volumes` 池已经逻辑承诺出了 `32 TiB`（`provisioned_capacity_gb`），因为 `max_over_subscription_ratio = 2.0`，调度器甚至还会继续放行新卷创建；而底层 `ceph df` 给出的冰冷真相是，算上三副本放大（`STORED 11 TiB -> USED 33 TiB`），物理池已经吃掉了 `68.4%`，真正还能安全写入的裸空间 `MAX AVAIL` 只剩下 `15 TiB`。如果业务方明天突然灌进来 `18 TiB` 原始日志，根本等不到触发 Cinder 账面超分上限，整座 Ceph 池就会先一步爆满锁死。

最后，我把 Cinder 与 Ceph RBD 双层账本最常见的五类联合故障现象、双方排查观测点及高频根因收拢成了一张速查表，方便你在值班时按层对齐时间轴快速破案。

| 典型故障现象 | Cinder 控制面检查点 | Ceph 数据面检查点 | 高频真实根因 |
| :--- | :--- | :--- | :--- |
| 新建卷长期缓慢 | `cinder-volume` 日志、镜像卷缓存是否命中 | `ceph health detail`、OSD 写入延迟与慢盘 | 首次拉镜像未命中缓存并触发格式转换，或集群存在慢 OSD |
| 卷显示 `in-use` 但虚机内看不到盘 | `connection_info`、Nova 计算节点 `libvirt` 日志 | `ceph auth` 权限与客户端连接报错 | 计算节点 `virsh secret` 缺失或失效、`client.cinder` 池权限不足 |
| 卷删除后池空间不下降 | 数据库是否仍残留该卷对应的 `snapshot` | `rbd du <pool>`、`rbd children` | 快照或分层克隆链依然冻结着旧 4 MiB 数据对象 |
| 业务读取延迟突然放大 | 近期派生量与 `rbd_max_clone_depth` 阈值 | `rbd info` 克隆层级深度与 OSD 延迟指标 | 克隆链过深引起穿透读放大，或后台回填恢复抢占业务 IO |
| 容量告警但 Cinder 账面仍有富余 | `cinder get-pools --detail`、`max_over_subscription_ratio` | `ceph df` 物理池真实已用率 | 超分比过高且业务真实写入兑现超预期，或 `cinder-volume` 心跳停滞导致旧账 |

除了上面表格里的症状对应，在真实排障里还有一个极易提升破案速度的习惯：一定要把 Cinder 日志与 Ceph OSD 日志的时间轴对齐起来看。业务报告「14:30 数据库卷 IO 卡死 20 秒」时，Cinder 控制面在 14:30 往往风平浪静（因为它根本不在数据路径上），真正记录着 `slow ops` 或 OSD 心跳抖动的，是同一时刻 Ceph 集群里的日志；而当 Ceph 反向报警「某个客户端持续异常刷写」时，你又能顺着 `rbd status` 里的 watcher IP 和 Cinder 的 `attachments` 表迅速定位到具体是哪台计算节点上的哪一台虚拟机实例（有关业务 IO 与恢复流量竞争的深潜分析，也可以延伸阅读 [[中间件/Ceph/15 业务 IO 与恢复流量的资源竞争|业务 IO 与恢复流量的资源竞争]]）。

在日常巡检脚本里，把 `openstack volume service list`、`openstack volume list --status error`、`cinder get-pools --detail` 这三条 Cinder 命令，与 `ceph df`、`ceph health detail`、`rbd du` 这三条 Ceph 命令绑在一起定时跑完存档，两层账本一旦出现偏差，在演变成线上事故之前就会提前在你的趋势图上亮起黄灯。

## 总结

在今天这篇文章中，我为你详细讲解了 OpenStack 块存储服务 Cinder 的核心架构、卷生命周期流转机制，以及 Ceph RBD 生产后端的对接与排障实践。

回顾整条推演主线，我们先从本地临时盘在迁移、单机可靠性与生命周期上的三重死结出发，还原了 `nova-volume` 独立成为 Cinder 的必然性，并用四个问题确立了块存储与本地 NVMe 的合理分工；接着拆解了 `cinder-api`、`cinder-scheduler`、`cinder-volume`（含 `tooz` Active-Active 多活机制）和 `cinder-backup` 四大组件，以及充当译码契约的 `volume type`；随后沿着 `attach` 时序图与 libvirt XML，揭示了 Cinder 只做撮合记账、QEMU/`librbd` 直连 Ceph OSD 读写 4 MiB 对象的解耦真相，并讲透了 COW 分层克隆、镜像卷缓存、`rbd_max_clone_depth` 拍平、iSCSI 与 RBD 的 `os-brick` 差异，以及在线扩容只能扩不能缩的边界。

而在生产实战与排障章节里，我们落到了 `pool` 级最小权限与 `virsh secret` 下发、优先用 `--consumer front-end` 落地 QEMU `<iotune>` 限速、快照与备份双轨保护、动用 `reset-state`/`force-detach` 前必查 `rbd status` watcher 的安全门、`cinder get-pools --detail` 对照 `ceph df` 的超分真相，以及双层账本联合排查表。归根结底，Cinder 的优雅之处在于「服务管机制与契约，后端管可靠与性能，人管保护策略与变更时机」。而在下一篇文章中，我们将顺着「虚拟机到底是从哪份出厂模板启动起来的」这个问题往前追一步，深入拆解 [[云原生/OpenStack/09 Glance 镜像服务——镜像流水线与制作实战|09 Glance 镜像服务]] 的状态机、存储后端以及云镜像制作与 `cloud-init` 的完整流水线。

## 参考资料

1. OpenStack Documentation, *Cinder Block Storage Architecture & Scheduler Guide*: https://docs.openstack.org/cinder/latest/admin/schedulers.html
2. Ceph Documentation, *Block Devices and OpenStack (RBD Integration & Least Privilege)*: https://docs.ceph.com/en/latest/rbd/rbd-openstack/
3. OpenStack Documentation, *os-brick Initiator & Connector Library*: https://docs.openstack.org/os-brick/latest/
4. OpenStack Documentation, *Cinder QoS Specs & Driver Support Matrix*: https://docs.openstack.org/cinder/latest/admin/basic-volume-qos.html
5. OpenStack Documentation, *Cinder Image-Volume Cache*: https://docs.openstack.org/cinder/latest/admin/image-volume-cache.html
6. Ceph Documentation, *RBD Layering, Snapshots & QoS Options*: https://docs.ceph.com/en/latest/rbd/rbd-snapshot/
7. 站内关联专栏：[[中间件/Ceph/00 专栏导览|Ceph 专栏]] · [[中间件/Ceph/07 RBD 块存储——快照、克隆与 Kubernetes CSI|Ceph RBD 块存储]] · [[中间件/Ceph/16 RBD 快照、克隆、备份及恢复验证|RBD 快照、克隆、备份及恢复验证]] · [[云原生/OpenStack/04 Nova 架构与调度——API、Scheduler 与资源模型|04 Nova 架构与调度]]
