---
title: "01 OpenStack 全景——从 NASA 与 Rackspace 的联姻到开源云操作系统"
date: 2026-12-16
tags: [OpenStack, 分布式系统, 云原生, 虚拟化]
keywords: [IaaS, CaaS, 云操作系统, Nova, Swift, 松耦合, 无共享, SLURP, OpenInfra]
aliases: [OpenStack全景, 开源云操作系统, OpenStack与Kubernetes对比]
---

# 01 OpenStack 全景——从 NASA 与 Rackspace 的联姻到开源云操作系统

**摘要：**

2010 年 10 月 21 日，NASA 与 Rackspace 将各自已经在生产环境里运行的云平台代码捐出并合并，命名为 OpenStack，企业自建基础设施即服务（IaaS）从此拥有了事实上的开源标准底座。本文是 OpenStack 专栏的第一篇，负责在深入单个服务之前先为你建立完整的全景坐标系。文章先回到 2006 年公有云冲击下的现实困境，还原这场由 AWS 逼出来的联姻，解释为什么最终赢下行业生态信任的是 OpenStack 而非同期起步的 Eucalyptus 或 CloudStack；接着拆解「云操作系统」这一比喻的准确边界与失真之处，用命令行与分层图铺开核心服务地图、高阶服务共性以及多租户概念骨架；随后顺着一次创建带云盘虚机的跨服务协作流程，深入分析松耦合与无共享架构带来的异步状态机、补偿回滚和分布式争议，并结合 OpenInfra 治理、SLURP 年度跳级升级与 VMware 替代潮重新评估「OpenStack 已死」之辩；最后重点厘清 OpenStack（IaaS）与 Kubernetes（CaaS）在控制面范式、隔离边界上的定位分野与四种互补共存形态，并交代控制面与数据面的排障分诊视角及本专栏 12 篇的学习路线。

## 被公有云逼出来的联姻：为什么会有 OpenStack

今天我和你分享的主题是：OpenStack 全景，以及它为什么会长成今天这副「松耦合服务联邦」的模样。

在钻进 Nova、Neutron、Cinder 这些具体组件之前，我们先退后一步，把整座大楼的图纸摊开看清楚。

如果你连 OpenStack 当年为什么诞生、它到底想解决哪一层问题、以及它和 Kubernetes 究竟是什么关系都没理顺，后面学到的每一个配置项和排障命令都会停留在零散碎片的层面。

要把 OpenStack 的来历讲明白，时间线得拨回 2006 年。

2006 年 3 月，Amazon 上线了对象存储 S3，紧接着在同年 8 月把弹性计算云 EC2（Elastic Compute Cloud）推向公测。

从那一刻起，企业获取一台服务器的计量单位从「台」变成了「小时」，交付周期也从「立项、招标、采购、到货、上架」变成了一张信用卡和几分钟等待。

这个变化真正击穿传统 IT 部门防线的地方其实不在单价，而在交付速度。

业务团队的迭代节奏是按周甚至按天推进的，过去走内部审批拿一台虚拟机动辄按月计算，而 EC2 把它压缩到了分钟级，结果大量业务部门开始绕开 IT 部门直接购买公有云资源，「影子 IT（Shadow IT）」迅速蔓延。

对传统 IT 部门而言，想把负载和预算留回墙内，唯一的出路就是把公有云的体验搬进自家机房：自助服务、按需分配、API 驱动，外加精确的计量计费。

这四个能力拼在一起，就是基础设施即服务（IaaS，Infrastructure as a Service）的完整诉求。

不妨做个反事实推演：假如 2010 年前后没有出现一个可自建的开源 IaaS 底座，企业会走向哪里呢？

答案大概率是两极分化，要么继续忍受手工运维的低效，要么把越来越多的核心业务全部搬上公有云。

不过，数据主权、合规审计、专线延迟与长期持有成本这四条约束，决定了金融、政务、电信和大型制造行业根本无法全盘倒向公有云。

自建私有云并不是情怀，而是现实约束下的理性选择。

可是要把「自建一朵云」拆开算账，工程量相当于同时做好几件硬骨头：用虚拟化把物理机切成多台隔离的虚拟机，用软件定义网络（SDN，Software Defined Networking）构建多租户隔离与互通网络，用分布式存储承接海量虚拟磁盘，再补齐多租户认证、配额和计量计费。

这些零件单拿出来各有各的开源实现，真正昂贵的是把它们拼成一套对外统一、对内自洽的系统。

OpenStack 的历史价值并不在于发明了虚拟化或软件定义网络，而在于把「把这些零件捏合成一朵云」这件事标准化了，让全行业不必各自重复造轮子。

巧合的是，2008 年前后有两家看似毫无交集的机构，分别被不同的痛点逼到了同一个墙角。

第一家是 NASA（美国国家航空航天局），它的艾姆斯研究中心（Ames Research Center）在 2008 年启动了 Nebula 项目，目标是给科研人员提供随取随用的计算资源。

走传统政府采购流程太慢，把航天科研数据放上商业云又撞上合规红线，Nebula 团队只好自己动手写了一套云平台控制器。

但自研的困境很快浮出水面：一个科研机构既养不起常设的庞大云平台研发团队，为航天任务定制的代码也很难吸引外部贡献者，Nebula 很快陷入了「自己勉强够用、外面无人共用」的孤岛状态。

第二家是老牌托管服务商 Rackspace，它创立于 1998 年，并在 2008 至 2009 年陆续推出了 Cloud Servers 与 Cloud Files 正式迎战公有云。

但只要把硬件采购规模摊开算一笔账就知道，正面跟 AWS 打价格战毫无胜算：AWS 的采购体量带来持续降价空间，Rackspace 每跟进一次就失血一次。

Rackspace 的破局思路非常清醒：与其在基础设施产品上跟平台型对手硬碰硬，不如把自家的基础设施代码开源，把对手原本独享的护城河填成全行业共享的公共道路，自己则退回到企业级运维、托管与技术服务这些 AWS 覆盖相对薄弱的方向。

而 Rackspace 手里恰好握着一份极其硬核的筹码，那就是已经在生产环境里服务着数万客户的 Cloud Files 对象存储后端。

一家机构被采购流程和自研维护成本逼到自救，另一家公司被规模效应价格战逼到换方向，两者的诉求在 2010 年夏天彻底重合了。

2010 年 7 月 19 日，NASA 与 Rackspace 正式官宣合作；同年 10 月 21 日，OpenStack 的第一个版本 Austin 按期发布。

首届设计峰会（Design Summit）在得克萨斯州奥斯汀举行，25 家公司的百余位架构师和开发者到场定路线、写代码，等到 Austin 正式发布时，参与机构已经超过 35 家。

在代码构成上，NASA 贡献了 Nebula 的计算控制器（其中也揉进了 Rackspace 内部控制器 Ozone 的部分代码），后来命名为 Nova；Rackspace 贡献了 Cloud Files 的存储后端，后来命名为 Swift。

特别值得留意的是 Austin 当年的 API 策略：它同时暴露了两套接口，一套兼容 AWS EC2 API，另一套是基于 Rackspace Cloud Servers API 的原生接口。

这种「两手策略」的意图非常直白：先用 EC2 兼容接口把 AWS 上现有的工具、脚本和运维习惯低成本接过来，降低迁移阻力，再通过原生接口为社区保留自由演进的空间。

而且在 Austin 发布当天，NASA 与 Rackspace 都已经在拿这份代码跑生产负载，其中 NASA 的规模以数千台服务器计。

这意味着 OpenStack 从第一天起就不是实验室里的玩具，而是两家机构把真实生产业务押上去的工程赌注。

不过，说到这里你可能会好奇：早在 OpenStack 诞生之前，开源 IaaS 领域并不是一片空白，为什么最终赢下来的不是 Eucalyptus、OpenNebula 或者 CloudStack 呢？

Eucalyptus 由加州大学圣塔芭芭拉分校在 2008 年孵化，起步更早且同样主打 EC2 API 兼容，但它后期的扩展性受限，而且部分核心企业级能力被留在了商业版里，开源纯度饱受质疑。

OpenNebula 也在 2008 年起步于欧洲科研项目，设计轻量灵活，但在商业厂商参与和生态体量上始终偏小，难以承接大规模企业联合建设。

Cloud.com 推出的 CloudStack 功能完整度其实不弱，口碑也一直不错，但它在 2011 年被 Citrix 收购、2012 年才捐给 Apache 基金会，长期以来在行业眼中依然被视为 Citrix 的自家项目，其他竞争厂商不愿意轻易把基础设施命脉压上去。

相比之下，OpenStack 直接打出了 Apache 2.0 许可证、双巨头带生产负载捐码、以及设计峰会公开共治这三张牌，把「厂商中立与开放治理」本身做成了一项产品能力。

**基础设施软件的选型周期以年计算，决定生态飞轮能不能转起来的从来不是某一行代码写得有多漂亮，而是参与者是否相信这个底座五年后依然中立且不会把自己绑死。**

后来的历史印证了这条规律：Eucalyptus 在 2014 年被 HP 收购后逐渐边缘化，CloudStack 稳守一方却再难撼动大局，而 OpenStack 的参与厂商名单在两年内扩张到了数百家。

技术上的差距可以通过版本迭代一步步追平，一旦生态信任拉开代差，后来者往往需要付出数倍时间才能偿还。

下面这张时间线图把 OpenStack 从 2006 年公有云冲击、2010 年双雄联姻到 2026.1 Gazpacho 版本的四个大阶段串联了起来。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph P1["萌芽与草创（2006-2012）"]
        A["2006.03-08<br/>AWS S3 与 EC2 公测"] --> B["2010.07-10<br/>NASA 与 Rackspace 官宣<br/>Austin 发布（Nova + Swift）"]
        B --> C["2012.04-09<br/>Essex: Keystone 转正<br/>Folsom: 拆出 Quantum/Cinder"]
    end
    subgraph P2["扩张期（2013-2015）"]
        D["2013.04-10<br/>Grizzly: Keystone v3<br/>Havana: 更名 Neutron"] --> E["2014-2015<br/>Juno/Kilo: DVR 落地<br/>Big Tent 大帐篷治理"]
    end
    subgraph P3["架构还债期（2016-2019）"]
        F["2017.02<br/>Ocata: Placement 独立<br/>cells v2 架构推进"] --> G["2017.08-2018.02<br/>Pike: Kolla 容器化部署<br/>Queens: 移除 EC2 API"]
        G --> H["2019.10<br/>Train: 城市命名收官"]
    end
    subgraph P4["稳态与重估期（2020-2026）"]
        I["2020.10<br/>更名 OpenInfra 基金会"] --> J["2023.03<br/>Antelope: YY.M 编号<br/>SLURP 年度跳级升级"]
        J --> K["2025-2026.04<br/>Epoxy / Flamingo（5500 万核）<br/>Gazpacho（2026.1）"]
    end
    C --> D
    E --> F
    H --> I

    classDef stage fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    class A,B,C,D,E,F,G,H,I,J,K stage
```

图 1 OpenStack 从 2006 年公有云冲击到 2026.1（Gazpacho）的演进时间线

如上图所示，这十六年里其实藏着三条非常清晰的架构暗线。

第一条暗线是持续拆分：早期的 Nova 几乎是一个什么都管的巨无霸，到了 Folsom（2012 年 9 月）拆出了网络与块存储，到了 Ocata（2017 年 2 月）又把资源库存记账拆成了独立的 Placement 服务，Nova 的演进史本质上就是不断把职责交出去的历史。

第二条暗线是网络重构与下沉：从早年内嵌在计算服务里的 `nova-network` 独立成 Neutron，再到 Juno（2014 年 10 月）与 Kilo（2015 年 4 月）周期落地 DVR（Distributed Virtual Router，分布式虚拟路由），把原本集中堵在网络节点上的三层转发能力下沉到每一台计算节点。

第三条暗线是部署容器化与升级节奏向生产妥协：Pike（2017 年 8 月）之后社区全面转向 Kolla 等容器化部署方式，并且终结了按设计峰会举办地命名的老传统（像 Grizzly 取自加州灰熊、Kilo 取自巴黎近郊国际计量局标准砝码、Mitaka 取自三鹰市、Ussuri 取自乌苏里江这些彩蛋也在 Train 之后谢幕）。

2023 年 Antelope 版本开始，社区主标识正式切换到 `YY.M` 年月编号，并全面落地 SLURP（Skip Level Upgrade Release Process，跳级升级发布流程）：开发侧依然保持半年一版，但每两个版本会指定一个年度「大版本」，允许生产用户一年升一次并直接跳过中间版本。

在社区治理机制上，2012 年成立的 OpenStack 基金会（2020 年 10 月更名为 Open Infrastructure Foundation，即 OpenInfra 基金会）还确立了一项非常值得后来者借鉴的分权设计。

出钱的成员企业组成董事会掌握商业与资源方向，但具体技术路线由社区选举出来的技术委员会（TC，Technical Committee）裁定，每个项目则由 PTL（Project Technical Lead）带着开发者执行「先写 Spec 规格文档、公开评审、再按发布火车合入」的工程纪律。

这种「出钱的不定技术，定技术的不出钱」的分权结构，就像业主委员会与规划局各司其职，最大程度防止了单一商业巨头挟持开源路线。

至于 2014 年引入的「大帐篷（Big Tent）」原则，则是一把双刃剑：它取消了核心项目与孵化项目的硬门槛，让生态在短短几年内百花齐放，但也直接导致官方大版本一度需要协调数十个交付物（例如 2025.2 Flamingo 发布页列出的交付物就超过四十个），间接推高了下游打包与运维协同的成本。

更细看一步，独立项目的自治权和统一发行列车其实是靠 `openstack/governance` 仓库里的一组发布模型规则拧在一起的。在 TC 治理框架下，不同定位的仓库并不强求同一种发版节奏，而是分别挂在三种主流模型上：像 Nova、Neutron、Cinder 这类互相存在强运行时依赖的核心服务采用 `cycle-with-rc`，每半年对齐同一个冻结节点切出候选版本再同步合流；像 `oslo.*` 公共库和 `python-openstackclient` 客户端采用 `cycle-with-intermediary`，只要有稳定修复就可以在周期中间随时发布小版本；而完全按自身节奏演进的工具或配套项目则归入 `independent` 模型。

与发版模型配套演进的还有社区协作场地的拆分：早期把用户布道和内核开发者闭门讨论全混在一起的设计峰会（Design Summit），后来演变为专注于工程落地的 PTG（Project Teams Gathering），让各个独立项目的 PTL 与核心维护者能提前把跨服务契约（例如 Nova 与 Placement 或 Neutron 的交互接口）谈清楚再落笔写 Spec。

老版本分支的维护周期也在近年做过一次非常务实的瘦身。过去社区用长期挂着的 `Extended Maintenance` 机制试图无限期保留旧分支补丁，结果大量无人认领的老分支拖垮了 CI 测试资源；社区随后在 2023 至 2024 年间将其改造为 `Unmaintained` 分支过渡机制，只有仍有人愿意投入 CI 维护的版本才能继续收补丁，无人看管的分支则按流程走向 EOL（End of Life）。

回到 SLURP 年度跳级升级本身，它的日历其实非常规整：自 2023.1 Antelope（SLURP）起，2023.2 Bobcat 为非 SLURP，2024.1 Caracal 为 SLURP，2024.2 Dalmatian 为非 SLURP，2025.1 Epoxy 为 SLURP，2025.2 Flamingo 为非 SLURP，2026.1 Gazpacho 再次轮到 SLURP。这里有一条硬边界需要记住：跳级只保证你能从上一个 SLURP 直接升到下一个 SLURP（比如 2024.1 直接升至 2025.1），并不意味着可以一口气跨过两三年任意连跳，因为数据库 Schema 收缩与弃用配置项仍按大周期推进。

正因为上游社区只输出源代码与发布规范，而不替企业兜底五年期安全回溯，真实生产环境里往往还会隔着一层「发行版打包层」。无论是社区系的 RDO、Ubuntu Cloud Archive 和 Kolla 容器镜像，还是商业厂商的打包发行版，本质上都在做同一件事：把几十个独立项目的版本锁进一份经过集成测试的兼容矩阵里，再按自身支持周期持续向后移植安全修复。

## 所谓「云操作系统」：服务联邦全景与多租户概念骨架

弄明白 OpenStack 从哪里来之后，我们再来看它最著名的官方定位：一个控制数据中心内大规模计算、存储与网络资源池的「云操作系统（Cloud Operating System）」。

把比喻逐项拆开核对，你会觉得它确实工整。

如果 Linux 是一台物理机的操作系统，那么 OpenStack 就想做整座数据中心的操作系统：Nova 对应处理器和内存的调度，Neutron 对应网络协议栈，Cinder 与 Swift 对应本地磁盘和外部对象存储，Glance 对应系统安装镜像，Keystone 对应账户与权限体系，Horizon 对应桌面环境，Kolla-Ansible 这类部署工具则近似发行版的安装器。

不过，比喻往往在它失真的地方最能暴露事物的本质，而「云操作系统」恰好在两处明显失真。

第一处失真是运行形态不同：Linux 内核是单体紧耦合的，一次系统调用同步进出内核态；而 OpenStack 是一组松耦合服务的联邦，根本不存在统一的「内核态」，服务之间只能靠 HTTP REST API 和消息队列打交道。

第二处失真是资源抽象粒度不同：操作系统的最小资源单位是进程与线程，而 OpenStack 的最小资源单位是虚拟机、租户网络和块存储卷。

**也就是说，OpenStack 借用了操作系统的定位，却没有继承操作系统的形态，它是用分布式系统的办法去回答数据中心资源管理的问题。**

理解这一点能直接纠正你的心理预期：把 OpenStack 当成单机操作系统的人，总会期待它装完就能静静运行、升级不打扰业务；而把它看作「服务联邦」的人，从第一天就会为多副本高可用、消息队列堆积、数据库升级窗口和跨服务状态对账做足准备。

接下来，我们把这组联邦服务拆开，放进下面这张核心服务与数据面分工对照表里，帮你建立整座平台的服务地图。

| 分类 | 核心服务（代号） | 控制面核心职责 | 对应的底层数据面 / 存储后端 | 专栏对应篇目 |
| :--- | :--- | :--- | :--- | :--- |
| 计算 | Nova | 虚拟机生命周期编排、调度与规格（flavor）管理 | 计算节点 libvirt / QEMU / KVM | 第 03 至 05 篇 |
| 计算 | Placement | 资源清单与分配记账本（Ocata 周期从 Nova 独立） | 独立数据库表（MariaDB） | 第 04 篇 |
| 计算 | Glance | 虚拟机镜像的注册、元数据管理与分发 | 本地文件系统、Swift、Ceph RBD | 第 09 篇 |
| 网络 | Neutron | 租户网络、子网、路由、浮动 IP 与安全组 | Linux Bridge、OVS、OVN、网络命名空间 | 第 06 至 07 篇 |
| 存储 | Cinder | 块存储卷的创建、挂载、快照与备份编排 | Ceph RBD、iSCSI、商业存储阵列 | 第 08 篇 |
| 存储 | Swift | 海量非结构化数据的 REST 对象存储 | 分布式存储节点（基于 Ring 环定位） | 第 10 篇 |
| 共享与入口 | Keystone / Horizon | 身份认证、服务目录与授权基础 / Web 控制台 | SQL 后端 + Fernet 密钥 / 无状态客户端 | 第 02 篇 |

表中刻意没有铺开另外几十个高阶项目，并不是它们没有生产价值，而是架构模式高度同构。

比如用来写模板批量创建拓扑的 Heat（对应 AWS CloudFormation 理念）、接管负载均衡职责的 Octavia、把物理服务器装机变成 API 调用的 Ironic、提供多虚机共享 NFS/CIFS 目录的 Manila、在虚机上拉起 Kubernetes 集群的 Magnum，以及负责数据库即服务的 Trove、DNS 服务的 Designate、密钥托管的 Barbican 和 GPU/FPGA 加速器管理的 Cyborg，它们在架构上几乎都复制了同一套「API 进程 + 调度器 + 执行代理 + 数据库 + 消息总线」骨架。

只要你把 Nova、Neutron、Cinder、Glance 和 Swift 这几根主梁彻底啃透，以后在业务中遇到任何一个高阶服务，看它的架构文档都会有强烈的既视感。

另外需要单独交代一下 Web 控制台 Horizon。

Horizon 基于 Python Django 框架写成，它的架构定位克制到了极点：一个纯客户端，除了自身会话外不维护任何业务数据，只是把用户在网页上的点击翻译成对各服务 REST API 的调用。

也就是说，哪怕 Horizon 进程彻底挂掉，也不会影响任何 CLI、SDK 调用或线上虚机运行；虽然社区后来也吸纳了新一代控制台 Skyline 来改善交互体验，但在真正的生产运维和自动化脚本里，可靠入口永远是命令行和 REST API。

我们可以直接在终端里敲下几条只读命令，亲眼看一看这张服务地图与多租户边界在运行中的集群里长什么样子：

```bash
$ openstack service list
+----------------------------------+-----------+-----------+
| ID                               | Name      | Type      |
+----------------------------------+-----------+-----------+
| 1a9b2c...                        | keystone  | identity  |
| 3d4e5f...                        | glance    | image     |
| 5f6a7b...                        | placement | placement |
| 7b8c9d...                        | nova      | compute   |
| 9d0e1f...                        | neutron   | network   |
| b1c2d3...                        | cinderv3  | volumev3  |
+----------------------------------+-----------+-----------+

$ openstack endpoint list --service nova
+-----------+-----------+--------------+----------------+---------+-----------+
| ID        | Region    | Service Name | Service Type   | Enabled | Interface |
+-----------+-----------+--------------+----------------+---------+-----------+
| 81aa22... | RegionOne | nova         | compute        | True    | public    |
| 82bb33... | RegionOne | nova         | compute        | True    | internal  |
| 83cc44... | RegionOne | nova         | compute        | True    | admin     |
+-----------+-----------+--------------+----------------+---------+-----------+
```

从上面两段输出里，你可以重点看清两件事：第一，客户端发出的每一次请求并不是写死连往某个 IP，而是先向 Keystone 的服务目录（Service Catalog）查询目标 `Type` 的入口地址；第二，同一个服务在同一个 `Region` 下会分别登记 `public`（对外入口）、`internal`（服务间内网调用）和 `admin`（管理通道）三类 `Interface` 端点。

在跨机房多区域部署里，多个独立的 `Region` 甚至可以共享同一套 Keystone 认证与目录，每个 `Region` 下面各自维护独立的 Nova、Neutron 和 Cinder 资源池。

如果你把客户端发出的一条 `openstack server list` 命令拆开看，真正的服务发现其实走完了严格的三步。第一步，客户端（底层是 `keystoneauth1` 或 `openstacksdk`）并不会先去连 Nova，而是拿着 `OS_AUTH_URL` 和用户名密码向 Keystone 发起 `POST /v3/auth/tokens` 认证请求，并在请求体里声明目标项目作用域（`scope`）。

第二步，Keystone 验明身份后，会把令牌放进 HTTP 响应头 `X-Subject-Token` 返回，同时在响应 JSON 的 `token.catalog` 数组里一次性吐出当前账户可见的全部服务目录，它的精简结构长下面这样：

```json
{
  "token": {
    "catalog": [
      {
        "type": "compute",
        "name": "nova",
        "endpoints": [
          {"region_id": "RegionOne", "interface": "public", "url": "https://cloud.example.com:8774/v2.1"},
          {"region_id": "RegionOne", "interface": "internal", "url": "http://10.10.0.10:8774/v2.1"}
        ]
      }
    ]
  }
}
```

第三步，客户端在本地遍历这份 `catalog`，严格按照 `(service_type, region_id, interface)` 这组三元组精确筛选出目标 URL（例如自动化平台在机房内网调用时选中 `compute` + `RegionOne` + `internal`），然后再携带 `X-Auth-Token` 头直连 `http://10.10.0.10:8774/v2.1/servers` 并发起业务请求与微版本协商。

这条发现链解释了一个线上极常见的迷惑现象：为什么外部脚本明明能拿到 Token（认证返回 `201 Created`），紧接着查询虚机列表却报 `Connection refused` 或 TLS 协议错误？根因往往是 Keystone 返回的 `catalog` 里写死了一个客户端网段不可达的内网地址，或者前置反向代理没有正确透传 HTTPS 协议头，导致 Keystone 目录里登记的是 `http://` 而后端负载均衡只开放了加密端口，把这一跳拆清楚就能省下大半小时乱查防火墙的工夫。

顺着服务目录，我们再把贯穿全专栏的多租户权限概念也用一次命令查验清楚：

```bash
$ openstack project list --domain default
$ openstack role assignment list --project prod --names
+--------+---------------+-------+--------------+--------+
| Role   | User          | Group | Project      | Domain |
+--------+---------------+-------+--------------+--------+
| member | ops@Default   |       | prod@Default |        |
| admin  | admin@Default |       | prod@Default |        |
+--------+---------------+-------+--------------+--------+
$ openstack quota show prod -f value -c Resource -c Limit | head -n 5
instances 50
cores 200
ram 512000
volumes 100
gigabytes 10240
```

这段输出把 OpenStack 的多租户骨架交代得非常直观：`domain`（域）是用户与项目的顶层命名空间，常用来映射企业子公司或对接外部 LDAP/AD；`project`（项目）是资源归属与配额（`quota`）核算的基本单位；`user`（用户）与 `group`（用户组）表示操作主体；`role`（角色）绑定在主体与 `project` 之间决定能干什么。

这里一定要提醒一个高频踩坑的历史包袱：Keystone v3（2013 年随 Grizzly 引入）才把早期的 `tenant`（租户）正式更名为 `project`，但两个词在不少老 API、监控指标和数据库表里依然长期并存——比如你去查 Nova 数据库的 `instances` 表，归属列至今仍叫 `tenant_id`。

以后在旧文档或源码里同时看见 `tenant` 和 `project`，脑海里自动把它们等价起来就行。

而在资源对象这一层，各个服务各管一类「货物」：`flavor`（规格）是 Nova 预定义的虚机型号（vCPU、内存、根盘）；`image`（镜像）是 Glance 托管的系统盘模板；`volume`（块存储卷）是 Cinder 管理的持久化云盘，虚机删除后仍可单独保留；`network` 与 `subnet` 是 Neutron 提供的二层租户网络与网段；`security group`（安全组）负责虚拟网卡粒度的包过滤；`floating IP`（浮动 IP）是可以跨虚机动态漂移的外网可达地址；`keypair`（密钥对）是注入虚机用于免密登录的 SSH 公钥。

把这两层合在一起记非常简单：资源对象是「货物」，`project` 是「账户」，`quota` 是这个账户能透支的「信用额度」，而 Keystone 负责回答「谁有权动这个账户」。

为了让你对整套服务联邦的上下分层有一个一眼看穿的画面，我把用户入口、控制面三件套、核心业务服务与三类数据面画在了图 2 里。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    U["用户 / 自动化脚本 / SDK"] --> H["Horizon 或 Skyline 控制台"]
    U --> CLI["OpenStack CLI / REST API"]
    H --> CLI
    CLI -->|"1. 认证与获取目录"| KS["Keystone<br/>身份认证与 Service Catalog"]
    CLI -->|"2. 业务请求"| NAPI["Nova API / Neutron API<br/>Cinder API / Glance API"]

    subgraph CP["控制面共享底座（故障爆炸半径为全平台）"]
        KS
        DB[("MariaDB / Galera 集群<br/>各服务独立 Schema")]
        MQ["RabbitMQ 消息总线<br/>oslo.messaging RPC / Notify"]
    end

    NAPI <-->|"读写状态"| DB
    NAPI <-->|"异步 RPC 派发"| MQ
    NAPI -.->|"同步 REST 协作"| GL["Glance / Placement"]

    subgraph DP["数据面组件（故障半径受限于单节点或单个后端）"]
        KVM["计算节点<br/>nova-compute + libvirt + QEMU/KVM"]
        OVS["网络与计算节点<br/>OVS / OVN + netns"]
        STO["存储后端<br/>Ceph RBD / iSCSI / Swift Ring"]
    end

    MQ -->|"compute.<host> 队列"| KVM
    MQ -->|"network / l2 代理队列"| OVS
    MQ -->|"volume 队列"| STO

    classDef client fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef ctrl fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef data fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class U,H,CLI client
    class KS,DB,MQ,NAPI,GL ctrl
    class KVM,OVS,STO data
```

图 2 OpenStack 服务联邦、控制面共享底座与数据面的分层架构

如上图所示，整座 OpenStack 平台其实只靠一条极其朴素的分界线就能切成上下两半：**控制面编排，数据面干活。**

上层的用户和自动化只面对 REST API，鉴权经由 Keystone，状态写入 MariaDB，异步任务通过 RabbitMQ 派发；而真正拉起虚拟机、配置虚拟网桥与流表、读写云盘数据块的脏活累活，全部下沉到彼此相对独立的数据面组件里执行。

## 松耦合与无共享：一次创建虚机的跨服务协作与分布式代价

看到图 2 里各个服务都有自己独立的数据库 Schema，你大概会马上追问一个架构设计问题：既然创建一台虚拟机需要 Nova、Placement、Glance、Neutron 和 Cinder 频繁协作，为什么不干脆让所有服务共用一个大库，用一条本地数据库事务把建记录、占 IP、挂云盘一次性原子提交呢？

这个问题恰恰直击 OpenStack 最核心的设计哲学——服务间松耦合与无共享（Shared-Nothing）架构。

在 OpenStack 的契约里，每个服务拥有独立的代码仓库、独立的数据库和独立的进程组，严禁跨服务直读数据库表。

Nova 想知道某块云盘有没有挂载成功，唯一的合法途径是调用 Cinder 的 REST API 或者等通知消息，它连 Cinder 数据库里到底建了哪几张表都无权关心。

把这套设计想象成一条自动化工厂里的独立工位：每个工位都有一本只有自己能翻阅的记账本（数据库），工位之间通过标准化的交接单（REST API）和车间对讲机（RabbitMQ）协作。

这样一来，今天你想给 Cinder 的账本加一张新表或者升级内部结构，只要对外接口契约不变，根本不必通知 Nova 停线陪跑。

这绝不是架构师拍脑袋的洁癖，而是当年踩过紧耦合大坑换来的教训。

在 OpenStack 最早的 `nova-network` 时代，网络功能就死死焊在 Nova 的代码与数据库里，结果网络逻辑的任何一次改动都会把虚拟机生命周期拖下水，厂商想接一套新交换机插件也得改 Nova 主干，扩展与升级互相死锁。

直到 Folsom（2012 年 9 月）痛下决心把网络拆成独立服务 Quantum（后因商标纠纷更名 Neutron）、把块存储拆成 Cinder，以及 Ocata（2017 年 2 月）把资源库存记账独立成 Placement，整个平台才重新获得并行演进的能力。

接下来，我们跟着一次真实的「创建带云盘虚拟机」请求，走一遍跨服务的同步 REST 与异步消息协作时序（为突出主干，图 3 省略了 `nova-conductor` 数据库代理层，完整细节将在第 04 篇和第 05 篇展开）。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    autonumber
    participant U as "用户 CLI"
    participant API as "nova-api"
    participant PL as "Placement / nova-scheduler"
    participant MQ as "RabbitMQ"
    participant NC as "nova-compute"
    participant GL as "Glance"
    participant NE as "Neutron"
    participant CI as "Cinder"

    U->>API: "POST /servers（规格、镜像、网络、卷）"
    API->>API: "校验配额，写入 DB（status=BUILD）"
    API->>MQ: "RPC call：请求选主机"
    MQ->>PL: "投递调度任务，查询库存并加权过滤"
    PL-->>API: "返回目标计算节点与分配记录"
    API->>MQ: "RPC cast：下发启动指令到 compute.<host>"
    API-->>U: "立即返回 202 Accepted（虚拟机处于 BUILD）"
    MQ->>NC: "消费创建指令"
    NC->>GL: "REST 获取镜像元数据与下载地址"
    NC->>NE: "REST 创建/绑定 Port（分配 IP 与安全组）"
    NC->>CI: "REST 预留并获取卷连接信息"
    NC->>NC: "拼装 libvirt XML 并拉起 KVM 虚机"
    NC->>MQ: "上报终态，更新 DB 为 ACTIVE"
```

图 3 创建一台带云盘虚拟机时的跨服务 REST 与 RabbitMQ 协作时序

从上图中不难看出，用户敲下创建命令收到成功响应的那一刻，虚拟机其实还远没有真正跑起来。

控制面采用的是典型的「先记账返回 `202 Accepted`、再异步派发执行」模型，而在 `nova-compute` 真正把虚机拉起之前，又要连续发起多次跨服务的同步 REST 调用去凑齐镜像、网卡和云盘。

在终端里通过 `openstack server show` 观察这台虚机，你就能直接读出这套异步状态机留下的痕迹：

```bash
$ openstack server show web-demo-01 -f yaml
OS-EXT-STS:power_state: Running
OS-EXT-STS:task_state: null
OS-EXT-STS:vm_state: active
addresses:
  private-net:
  - 10.20.1.42
flavor: 2c4g (2c4g)
id: 0f4d8e2c-9a1b-4c3d-8e5f-1234567890ab
image: rocky-9-base (a1b2c3d4-...)
status: ACTIVE
volumes_attached:
- id: 55667788-aabb-ccdd-eeff-001122334455
```

留意输出里的 `OS-EXT-STS:vm_state`、`task_state` 和 `power_state` 这三个字段。

`status` 只是对外展示的汇总标签，而真正的编排真相藏在这组状态机三元组里：正常运转时 `vm_state` 是 `active`、`task_state` 是 `null`、`power_state` 是 `Running`；如果某一步卡住了，你往往会看到 `task_state` 停在 `scheduling`、`networking`、`block_device_mapping` 或 `spawning`，一眼就能反推出请求死在图 3 的哪一跳上。

不过，无共享架构从来都不是免费的午餐。

**既然服务之间没有共享数据库和跨库分布式事务，那么每一次跨服务操作就天然变成了最终一致性问题，平台付出的账单就是复杂的状态机、补偿回滚逻辑以及无处不在的中间态。**

我们顺着图 3 推演一条失败回滚路径就能看清这张账单。

假设创建虚机时 Cinder 已经把云盘挂载信息建好了，Neutron 也已经把端口和 IP 占下了，结果到了第 11 步 `nova-compute` 发现计算节点本地目录写满、`libvirt` 拉起虚机失败。

因为没有两阶段提交（2PC）帮我们跨三个服务一键原子回滚，Nova 只能把虚机标记为 `ERROR`，再由代码里的补偿分支逐一通知 Neutron 删除端口、通知 Cinder 解除挂载。

万一偏偏在补偿删端口的那几秒里网络抖动或者控制面接口超时，这条删除请求失败了，Neutron 数据库里就会永远躺着一个无人认领的「孤儿端口」——它占着子网里的宝贵 IP，却没有任何虚机挂在上面。

这种分布式一致性复杂性并不会被架构消灭，它只是从紧耦合代码里转移到了各服务的状态机、周期任务以及运维工程师的定期对账工作里。

也正是围绕这套联邦架构，行业里对 OpenStack 的争议十几年来从未停息。

平心而论，批评者的四条指控几乎条条切中要害：

- 复杂度高：几十个服务、数百个配置项和多层依赖叠加，学习曲线在主流基础设施软件里名列前茅，发行版与 Kolla-Ansible 降低了部署门槛，却消除不了排障理解成本。
- 升级周期痛苦：过去半年一版的节奏对生产运维极不友好，跨版本升级动辄以周计，SLURP 年度跳级机制缓解了频率压力，但多服务版本协调的根因依然存在。
- API 风格不统一：Nova 有 `flavor`，Cinder 有 `volume type`，Neutron 靠扩展插件打补丁，各服务的分页、过滤和批量操作语义互不一致，虽然 `openstackclient` 统一了命令行入口，但底层差异仍在。
- 微服务化不彻底：OpenStack 的拆分止步于「服务」粒度，每个服务内部（例如 Nova 里的 `api`、`scheduler`、`conductor`、`compute`）依然共享同一套代码和数据库 Schema。

站在架构权衡的角度看，前三条确实是「联邦制」架构的固有税，但第四条反而更像清醒的粒度选择：服务间按组织与变更节奏拆分，服务内按需保持共享代码，胜过为了追求名词好看而盲目把同一个领域拆碎。

说到这里，不妨顺带正面回应那个每隔两年就要被翻出来炒一次的话题：「OpenStack 是不是已经死了？」

如果只看硅谷创业媒体和年度峰会的喧嚣程度，唱衰的声音确实不是空穴来风：2016 年前后一批明星私有云创业公司转型退场，公有云市场连年高速扩张，确实不断挤压着私有云的舆论空间。

可如果翻开真实的装机数字，你会看到另一幅截然不同的图景。

根据 OpenStack 官方发布的 Flamingo（2025.2）报告，全球 OpenStack 生产部署规模已经超过 5500 万核心（较 2025 年初 Epoxy 发布稿口径的 4500 万核仍在显著增长），CERN 欧洲核子研究中心的科学云、Walmart 以及国内各大电信运营商依然运行着全球最大的一批私有云。

更耐人寻味的是，社区在 Epoxy（2025.1）发布稿里直接打出了「VMware 替代方案」的定位：2023 年底 Broadcom 完成对 VMware 的收购并大幅调整许可与定价策略后，大批原本留在 VMware 上的企业重新评估了开源虚拟化底座。

历史在这里开了一个循环的玩笑：当年 OpenStack 立项时的假想敌是 AWS，十几年后最大的拉新引擎却变成了 VMware 的涨价函。

再加上欧洲多国推进的数字主权（Digital Sovereignty）采购要求，以及国内金融、政务、电信行业对数据本地可控的刚性合规红线，OpenStack 实际上完成了一次非常健康的生态位收敛。

**它没有变成颠覆公有云的万能替代品，而是稳稳扎根成了大规模私有云、电信云与主权云的基础设施底座。**

判断一个基础设施项目值不值得投入，别只听媒体的讣告，看两个朴素指标就够了：有没有和你规模相仿的大厂在拿它跑核心生产，以及它的发布列车（比如 SLURP 年度跳级升级与 2026.1 Gazpacho）是不是还在准点发车。

就今天而言，这两条 OpenStack 都还站得住。

## IaaS 与 CaaS 之辨：OpenStack 和 Kubernetes 的定位分野与互补

把视野拉回今天的技术生态，绕不开的一个核心拷问一定是：既然我们已经有了 Kubernetes，而且它同样自称「云原生操作系统」，那么 OpenStack 和 Kubernetes 到底是什么关系，未来会不会由 Kubernetes 把 OpenStack 彻底取代呢？

这场争论之所以火药味十足，恰恰源于两者表面上的高度相似：它们都管理着一池可调度的算力资源，都能在多台服务器间动态编排负载，甚至血统里都流淌着超大规模机房的基因——Kubernetes 脱胎于 Google 运行了十余年的 Borg 系统，而 OpenStack 的第一行代码写在 NASA 艾姆斯研究中心的机房里。

不过，只要把两者放到同一张对照表上逐层比对，定位分野就会一清二楚。

| 对比维度 | OpenStack（IaaS） | Kubernetes（CaaS / 应用编排） |
| :--- | :--- | :--- |
| 核心定位 | 基础设施即服务：交付虚拟硬件与租户网络 | 容器编排平台：交付应用运行环境与声明式编排 |
| 最小管理对象 | 虚拟机（Instance）、租户网络、块存储卷、镜像 | Pod、Service、Deployment、ConfigMap、PVC |
| 控制面形态 | 几十个松耦合服务，多库 + RabbitMQ 异步总线 | 统一控制面：API Server + etcd + 各类控制器 |
| API 与编程范式 | 命令式与异步状态机并存，各服务 REST 风格不一 | 声明式 API，基于乐观并发与 Reconcile 控制循环 |
| 网络模型 | 多租户二层/三层隔离网络（VLAN / VXLAN / DVR） | 默认扁平 Pod IP 网络，靠 NetworkPolicy 做访问策略 |
| 存储抽象 | Cinder 块、Swift 对象、Glance 镜像各自独立 | CSI 插件标准统一挂接 PV / PVC / StorageClass |
| 安全隔离边界 | 虚拟机强隔离，每个租户拥有独立 Guest OS 内核 | 容器共享宿主机内核，靠 Namespace 与 Cgroups 隔离 |
| 故障切换与弹性 | 面向持久资源，扩容与迁移以数十秒至分钟计 | 面向可销毁实例，副本拉起与滚动更新以秒级计 |
| 典型承载负载 | 传统企业应用、核心数据库、电信 NFV、HPC 与合规负载 | 微服务、Web 服务、无状态弹性业务、AI 训练与推理调度 |

读完这张表，我可以用一个贴切的生活类比帮你把两者的边界钉死：OpenStack 交付的是带独立防盗门、独立水电表和完整承重墙的「毛坯房」，租户进去之后装 Windows 还是装某个老版本 Linux 内核都可以，隔壁失火也不容易烧过来；而 Kubernetes 交付的是一条标准化家具的「自动化组装流水线」，哪套家具坏了立刻自动换新、流量大了自动多摆十套，前提是房子本身的地基、水电和网络得先有人盖好。

从底层控制面范式看，这种差异比表层功能更深刻。

正如我在 [[云原生/Kubernetes核心原理与架构/01 从 Borg 到 Kubernetes——为什么容器编排的本质是云原生操作系统|从 Borg 到 Kubernetes]] 一文中剖析的那样，Kubernetes 选择了一条极其统一的道路：全集群共享一个 API Server 与一套 etcd 状态存储，所有资源对象遵循一致的声明式 Schema，控制器通过 List-Watch 监听变化，持续把实际状态调谐到期望状态。

而 OpenStack 则代表了上一代分布式系统的典型取舍：为了支持强租户隔离、异构虚拟硬件以及几十个独立演进的厂商驱动生态，它把状态拆进了各服务的 MariaDB 库，用 RabbitMQ 串联起一次次带回滚补偿的异步工作流。

不妨把同一个运维场景拿出来比一下：假设你要给一套无状态 Web 服务从 3 个实例扩到 10 个实例，Kubernetes 只需要改一个 `replicas: 10` 字段，控制器几秒内就会并发拉起 7 个共享内核的容器 Pod；而如果你要给一套跑着特定内核模块和独立审计要求的传统数据库扩容，OpenStack 要依次经历配额检查、跨服务建卷、分配租户 VLAN/VXLAN 端口、启动带独立 Guest OS 的虚机等一整套持久资源流程，耗时往往在数十秒到分钟级。

反过来看，Kubernetes 天生管不了物理交换机端口、带外裸金属装机和强内核隔离的多租户虚拟网络，OpenStack 也管不了应用层的秒级滚动更新、服务发现和声明式副本自愈。

至于常被提起的「容器共享内核隔离弱于虚拟机」这一短板，详情你可以结合 [[云原生/容器运行时与镜像原理/01 容器的本质——从进程边界、Linux Namespace 到 OCI 运行时标准|容器的本质]] 与 [[云原生/容器运行时与镜像原理/06 容器安全边界与沙箱容器——Capabilities、Seccomp 与 Kata、gVisor 架构对比|容器安全边界与沙箱容器]] 对照阅读。

有意思的是，正是在这个交界处，OpenInfra 基金会把 Kata Containers 也纳入了伞下：对外保留 Kubernetes 和 OCI 容器的声明式体验，底下却给每个 Pod 套上一只轻量级微虚拟机（MicroVM），把容器的交付效率和虚拟机的内核隔离边界焊在了一起。

因此，在真实生产环境里，「谁取代谁」往往是个伪命题，成熟团队都会根据负载结构选择下面四种互补共存形态之一。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    subgraph M1["形态一：OpenStack 之上跑 K8s（最主流）"]
        K1["Kubernetes 集群（Node 为虚机）"] --> O1["OpenStack IaaS（Nova / Neutron / Cinder）"]
    end
    subgraph M2["形态二：K8s 之上跑 OpenStack 控制面"]
        O2["OpenStack 控制面服务 Pod<br/>（OpenStack-Helm / Airship）"] --> K2["底层基础设施 K8s 集群"]
    end
    subgraph M3["形态三：Kata Containers 融合隔离"]
        K3["Kubernetes Pod API"] --> KT["Kata RuntimeClass（MicroVM 独立内核）"]
    end
    subgraph M4["形态四：双底座并行各管一摊"]
        L1["存量数据库 / 传统 ERP / NFV"] --> OS4["OpenStack"]
        L2["新微服务 / 云原生中间件 / AI"] --> K4["Kubernetes"]
    end

    classDef top fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef bot fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef mix fill:#44475a,stroke:#ffb86c,color:#f8f8f2

    class K1,O2,K3,L1,L2 top
    class O1,K2,OS4,K4 bot
    class KT mix
```

图 4 OpenStack（IaaS）与 Kubernetes（CaaS）的四种生产互补与共存形态

从上图中不难看出，这四种形态覆盖了绝大多数企业从传统虚拟化向云原生演进的现实路径。

形态一是当前私有云里最主流的组合：基础架构团队用 OpenStack 管好物理机池、租户 VPC、负载均衡和 Ceph 块存储，再通过 Magnum 或者 Cluster API Provider OpenStack（CAPO）在虚拟机上按需拉起多套彼此强隔离的 Kubernetes 集群，让不同业务线各自拿着独立「毛坯房」运行自己的云原生流水线。

形态二常见于电信运营商与超大规模私有云团队，他们反过来借用 Kubernetes 的容器化编排、滚动升级和自愈能力去托管 OpenStack 自己那几十个控制面服务进程（例如 OpenStack-Helm 或 Airship），相当于用 Kubernetes 去运维 OpenStack 的控制面。

把形态一和形态二的架构边界摊开细算，两者的取舍远比画一张上下层框图要锐利得多。在形态一（K8s 跑在 OpenStack 虚机之上）里，两套系统靠 `cloud-provider-openstack` 里的 CCM（Cloud Controller Manager）和 `cinder-csi-plugin` 打通：K8s 创建 `Service type=LoadBalancer` 时自动调用 Octavia 建负载均衡器，挂载 PVC 时自动让 Cinder 建卷并挂进对应的虚机节点，新建集群甚至可以直接交给 Cluster API Provider OpenStack（CAPO）或 Magnum 批量拉起节点虚机。

但这种「虚机托举容器」的双层叠放也会同时带来三笔真实账单。第一笔是网络双重封装开销：虚机本身已经跑在 Neutron VXLAN 隧道里（MTU 常降到 `1450`），里面 Kubernetes 再叠一层 Flannel 或 Calico Overlay，MTU 会二次掉到 `1400` 甚至更低，不仅增加封包损耗，排查「小包通大包卡死」时还得同时对齐物理交换机、Neutron 和 CNI 三层 MTU。

第二笔是存储挂接上限与并发限流：单个节点虚机上能挂载的 Cinder 卷数量受虚拟 PCI/SCSI 槽位及 Nova/Cinder 并发锁制约，而且一旦计算节点发生宿主机掉电，Kubernetes 的 `Pod` 驱逐超时和 OpenStack 的宿主机失联检测、虚机疏散（`evacuate`）超时如果没对齐，就容易出现同一个有状态应用在两边同时拉起的脑裂风险。

再把视角翻过来，看形态二（OpenStack 控制面跑在 K8s 之上）时，必须先澄清一个新手极易混淆的概念：同样是「容器化 OpenStack」，Kolla 体系里的 `kolla-build` 和 `kolla-ansible` 只是把服务打包成容器镜像并用 Ansible 直接部署在宿主机的 Docker 或 Podman 上，它本身并不引入 Kubernetes 控制面；而 OpenStack-Helm 则是更激进的一步，它把 Keystone、Nova 控制面、Neutron 服务端、MariaDB 与 RabbitMQ 全写成 Helm Chart 交给底层 Kubernetes 去编排调度和滚动升级。

也就是说，`kolla-ansible` 的优势是依赖链短、故障半径直截了当，排障时 SSH 登到控制节点敲 `docker ps` 和看 `/etc/kolla` 就能摸到底；而 OpenStack-Helm 借到了 Kubernetes 的 `initContainers` 任务依赖编排（比如等数据库 `db_sync` 跑完再拉 API Pod）、健康探针自动拉起与声明式发布能力，代价却是凭空多维护了一整套底层 Kubernetes 集群，并必须严密切断「循环依赖」。

如果把 OpenStack 计算节点的 `nova-compute` 也托管进 Kubernetes `DaemonSet`，一旦运维不小心触发节点升级或容器重建，关键在于绝不能让容器重启连带杀掉宿主机上正在运行的 QEMU 虚机进程，通常要让 `libvirt` 数据目录、socket 与 QEMU 进程生命周期解耦，或者将控制面 K8s 部署在完全独立的管理物理节点池上，严禁「承载 OpenStack 控制面的 K8s 集群反过来跑在自己托管的那朵 OpenStack 虚机里」，否则一次控制面断电重启就会陷入谁也拉不起谁的死锁。

形态三用 Kata Containers 省掉了在完整虚拟机里再嵌套一层操作系统的资源损耗，特别适合多租户 SaaS 或运行不可信代码的合规场景。

形态四则是转型期最务实的选择：存量数据库、传统 ERP 和需要强内核隔离的业务安稳留在 OpenStack 上，新建的微服务和云原生 AI 推理直接跑在裸金属 Kubernetes 上，不为了追求时髦而强行迁移。

当然，讲到这里必须把适用边界和反例交代清楚，免得这篇文章变成对 OpenStack 的单方面辩护。

如果你的服务器规模只有个位数，搭一套包含 MariaDB Galera、RabbitMQ、Keystone 和 Neutron 的服务联邦纯属自找麻烦，一台装好 KVM 与 `libvirt` 的宿主机配合几段自动化脚本反而诚实又省心。

如果你是刚起步的纯云原生团队，既没有历史虚机包袱，也没有严格的境内数据主权或等保物理隔离红线，直接上公有云或裸金属 Kubernetes 才是最优解，强行引入 OpenStack 只会变成纯粹的运维负资产。

说到底，自建 OpenStack 只有同时满足三条硬约束时才是一笔划算的账：资源规模大到公有云账单难以承受、负载结构里需要强内核隔离或存量虚机占比足够高、而且组织确实养得起一支专职的基础设施运维团队。

三条里只要缺任何一条，在按下部署键之前都值得先冷静掂量掂量。

## 控制面与数据面的排障视角与本专栏路线图

确立了 OpenStack 在云原生版图里的位置后，我们最后把视角切回你每天真正要面对的排障现场。

在整套 OpenStack 体系里，最具指导意义的一条分诊准则，正是我们在图 2 里画出的那条水平分界线：区分控制面（Control Plane）与数据面（Data Plane）。

不妨用两个极常见的真实告警做一次对照演练。

第一种告警：业务方反馈「所有新创建的虚机都卡在 `BUILD` 超时，挂卷接口也报 504」，但监控显示机房里已经跑着的几千台业务虚机 SSH 延迟稳稳停在 0.5 ms，流量毫无波动。

这几乎可以立刻判断故障落在控制面——Keystone、各服务 API、调度器、MariaDB 或 RabbitMQ 出了状况，存量虚机的数据路径根本没受影响。

第二种告警：OpenStack 控制台创建查询飞快、各服务 API 全部返回 200，唯独某一个租户子网里的虚机出现「`ping` 小包丝滑顺畅，传大文件或做 TLS 握手直接卡死」。

这说明控制面大体无辜，问题大概率藏在计算节点的 `libvirt`/KVM、OVS 流表、VXLAN MTU 扣减或存储后端等数据面里。

接手告警时，下面这组 30 秒就能跑完的只读命令，正好帮你把这两层交叉核对一次：

```bash
# 1. 控制面视角：依赖 Keystone、API 和 DB，确认各服务心跳与网络代理是否在线
$ openstack compute service list
$ openstack network agent list

# 2. 数据面视角：直接登录目标宿主机绕过云平台 API，确认虚机进程本体是否存活
$ virsh list --all
 Id   Name                State
-----------------------------------
 14   instance-00000042   running
```

这两组命令各自站在分界线的两头：第一组反映的是「平台控制中枢还能不能发号施令」，第二组直接和计算节点本地的 `libvirt` 对话，反映的是「虚机这个进程到底还在不在干活」。

养成这个习惯之后，你就不会再犯「虚机好端端跑着却慌忙重启宿主机」，或者「数据库锁死导致 API 返回 500 却一头扎进 KVM 日志里找半天」的低级错误。

而且，从大量一线故障复盘的分布规律看，影响全平台的重大故障往往并不发生在计算节点 KVM 本体上，而是高度集中在三类公共路径上：RabbitMQ（队列积压、消费者掉线、内存触发流控与网络分区脑裂）、MariaDB/Galera（仲裁丢失冻结、流控拖慢全集群、热点行死锁与连接数打满），以及虚拟网络数据面（MTU 不一致、OVS 流表错乱与网络命名空间残留）。

原因很简单：数据面组件彼此独立，故障半径天然受限于单台宿主机或单个存储池；控制面组件被几十个服务共同依赖，一处发炎全身发烧。

这正是我把下一篇直接安排给控制面三件套的原因，也构成了整条 OpenStack 专栏 12 篇正文的编排主线，完整路线图见图 5。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph G1["第一阶段：全景与地基"]
        A1["01 OpenStack 全景"] --> A2["02 控制面三件套<br/>MariaDB / RabbitMQ / Keystone"]
        A2 --> A3["03 虚拟化地基<br/>KVM / QEMU / libvirt"]
    end
    subgraph G2["第二阶段：四大核心服务"]
        B4["04 Nova 架构与调度"] --> B5["05 实例生命周期与迁移"]
        B5 --> B6["06-07 Neutron 网络两篇"]
        B6 --> B8["08 Cinder 与 Ceph RBD"]
        B8 --> B9["09 Glance 镜像服务"]
        B9 --> B10["10 Swift 对象存储"]
    end
    subgraph G3["第三阶段：生产部署与故障诊断"]
        C11["11 部署与变更演进<br/>Kolla-Ansible"] --> C12["12 可观测性与生产故障诊断"]
    end

    A3 --> B4
    B10 --> C11

    classDef g1 fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef g2 fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef g3 fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class A1,A2,A3 g1
    class B4,B5,B6,B8,B9,B10 g2
    class C11,C12 g3
```

图 5 OpenStack 专栏 01 至 12 篇的系统学习路径

从上图中不难看出，整个专栏严格模仿了一次真实的私有云生产建设顺序：先建立全景并打牢控制面和虚拟化两块地基，再逐层拆透计算、网络、块存储、镜像和对象存储五大核心服务，最后收束到 Kolla-Ansible 生产部署升级以及可观测性与根因排查实战。

同时，为了避免与知识库里相邻专栏重复，边界也划得十分清楚：宿主机 CPU 调度、EPT、内存气球与热迁移脏页收敛的内核机理归 [[Linux/KVM虚拟化与性能工程/00 专栏导览|Linux KVM 虚拟化与性能工程]]；Ceph RBD 块存储与 RGW 对象网关的底层实现归 [[中间件/Ceph/00 专栏导览|Ceph 专栏]]；而采集器协议与通用指标建模归 [[SRE/指标/02 指标数据模型与采集——vmagent 与 Prometheus 协议|vmagent 与 Prometheus 协议]]。

在阅读后续十一篇时，我还建议你始终带着一个很管用的思维习惯：每遇到一个新组件或新机制，别只记它正常运转时是什么，一定要顺手推演一遍「假如它此刻挂了，哪类操作会失败、哪类业务还能活着」。

把这套反事实推演练熟了，OpenStack 的复杂度就会从一团吓人的名词网，变成一张因果分明的工程图。

## 总结

在今天这篇文章中，我为你详细讲解了 OpenStack 的诞生背景、云操作系统服务联邦模型、松耦合与无共享架构的分布式账单，以及它与 Kubernetes 这套容器编排平台之间的定位分野与互补形态。

回顾整条脉络，OpenStack 源于 2010 年 NASA 与 Rackspace 应对公有云冲击的联姻，靠 Apache 2.0 许可证、双巨头生产背书和董事会与技术委员会分权的中立治理，赢下了私有云底座的行业信任票。

在架构设计上，它没有走单体内核路线，而是用 REST 同步调用加上 RabbitMQ 异步消息，把计算、网络、存储拆成互不直读数据库的服务联邦；为了换取组件独立演进和单点故障隔离，它明确承担了异步状态机、补偿回滚、中间态堆积以及定期对账的分布式代价。

而面对 Kubernetes 这套云原生操作系统，两者从来不是非此即彼的替代关系：OpenStack 擅长提供带独立内核的虚拟硬件和多租户网络底座，Kubernetes 擅长声明式的应用编排与秒级弹性自愈，它们在真实生产环境里长期以「VM 之上跑 K8s」「K8s 托管 OpenStack 控制面」「Kata 融合隔离」或「双底座各管一摊」四种方式共生互补。

理清整张全景地图之后，在下一篇文章 [[云原生/OpenStack/02 控制面三件套——MariaDB、RabbitMQ 与 Keystone|02 控制面三件套——MariaDB、RabbitMQ 与 Keystone]] 中，我们将直接推开控制面机房的大门，把 MariaDB/Galera、RabbitMQ 和 Keystone 的内部机制、队列积压与脑裂死锁故障，连同它们如何改写 API 与 RPC 状态一一拆透。

## 参考资料

1. OpenStack 官方博客，*Introducing OpenStack* 与 *Announcing The OpenStack 2010.1 "Austin" Release*：https://www.openstack.org/blog/
2. OpenStack Releases 官方版本站点（Austin 至 2026.1 Gazpacho）：https://releases.openstack.org/
3. OpenStack 官方发布稿，*OpenStack Flamingo (2025.2) Release* 与 *OpenStack Epoxy (2025.1) Release*（SLURP 机制与全球部署规模口径）：https://www.openstack.org/software/
4. OpenStack 技术委员会规范，*Release Identification/Name*：https://governance.openstack.org/tc/reference/release-naming.html
5. OpenStack Neutron 官方文档，*Scenario: High Availability using Distributed Virtual Routing*：https://docs.openstack.org/neutron/latest/admin/deploy-ovs-ha-dvr.html
6. OpenStack 文档中心，*Architecture Design Guide* 与 *OpenStackClient*：https://docs.openstack.org/
7. OpenInfra Foundation 官方站点（Kata Containers、OpenStack 等项目治理）：https://openinfra.org/
