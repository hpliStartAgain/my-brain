---
title: "02 控制面三件套——MariaDB、RabbitMQ 与 Keystone"
date: 2026-12-16
tags: [OpenStack, 分布式系统, 高可用, 故障排查, 运维]
keywords: [Keystone, Fernet, RabbitMQ, QuorumQueue, oslo.messaging, MariaDB, Galera, wsrep, 认证式复制, 流控, 死锁]
aliases: [OpenStack控制面三件套, RabbitMQ与MariaDB故障定位, Galera脑裂与队列积压]
---

# 02 控制面三件套——MariaDB、RabbitMQ 与 Keystone

**摘要：**

OpenStack 的几十个服务虽然在架构上信奉彼此无共享数据库，但它们却把身份认证（Keystone）、消息总线（RabbitMQ）与数据库集群（MariaDB/Galera）这三件基础设施彻底共享了，任何一件异常都会导致全平台的创建与变更操作瘫痪。本文沿着「请求链路中的同步转异步边界」这一核心主线，把控制面三件套的内部机制、设计取舍与典型故障串联起来讲解。文章先说明为什么「接口直接报错」往往指向数据库，「返回 202 成功但虚机永远卡在创建中」往往指向消息队列，以及为什么「底层已占资源但数据库未回写」才是最危险的状态；接着拆解 Keystone 从 UUID 到 Fernet 的四代令牌演进、密钥轮换漂移与策略分权模型；随后深入 `oslo.messaging` RPC 与通知语义、RabbitMQ 队列积压、消费者掉线、经典镜像队列脑裂到 Raft 仲裁队列迁移以及心跳断连引发的重连风暴；再还原 Galera 认证式复制、流控、仲裁丢失脑裂、`grastate.dat` 恢复风险与热点行死锁如何改写状态；最后收拢为四种组合故障判据矩阵、证据可信度排序、「先状态后动作」恢复流程及三件套升级巡检基线。

## 为什么控制面三件套是全平台的公共故障路径

今天我和你分享的主题是：OpenStack 控制面三件套（Keystone、RabbitMQ、MariaDB/Galera），以及它们出故障时究竟是怎么一步步把 API 请求和虚拟机状态拖进泥潭的。

在上一篇文章 [[云原生/OpenStack/01 OpenStack 全景——从 NASA 与 Rackspace 的联姻到开源云操作系统|01 OpenStack 全景]] 中，我们建立了「控制面编排、数据面干活」的坐标系，并强调服务之间严禁互查数据库。

不过「无共享」说的是服务与服务之间互不耦合，并不代表服务与底层基础设施也是各自独立的。

恰恰相反，几十个 OpenStack 服务把三样东西彻底共享了：一套数据库集群（MariaDB/Galera）、一套消息总线（RabbitMQ）和一个身份服务（Keystone）。

你可以把整座 OpenStack 平台想象成一栋联合办公大楼：几十家公司各自经营，每家都有自己上锁的文件柜（独立的数据库 Schema），互不翻看对方账本。

但整栋楼共用同一个档案室（MariaDB）、同一个收发室（RabbitMQ）和同一套门禁系统（Keystone）。

门禁坏了，谁都进不了楼；档案室关门，新单据没法记账；收发室停摆，跨部门派工单全部压在窗口里——但已经出门在外干活的员工（正在运行中的虚拟机）其实一切照常。

更棘手的地方在于，这三个组件并不是为了 OpenStack 发明的。

MySQL 诞生于 1995 年，RabbitMQ 首个版本发布于 2007 年（AMQP 0-9-1 规范于 2008 年定稿），Keystone 最年轻也是在 2011 年 Diablo 周期才启动、直到 2012 年 Essex 才被核心服务强制接入。

它们都是经历过十几年考验的通用基础设施，各自的默认设计假设都是「一般业务场景」，偏偏 OpenStack 的用法在三个维度上把默认假设逐一击穿：连接数极多、RPC 消息极碎、令牌校验频率与全平台 API 调用量同阶。

而且这三件套之间存在强烈的故障传染链。

举个例子，假如数据库底层某块磁盘变慢导致事务提交拖长，消费 RabbitMQ 消息的工作线程就会卡在落库这一步，未确认消息（unacked）随之堆积。

当 RabbitMQ 内存涨到默认的 40% 高水位时，它会立刻触发流控阻塞所有发布端；发布端一挂起，各服务的 API 开始大面积超时，外部自动化脚本和客户端又发起疯狂重试，海量重试请求转头打在 Keystone 的鉴权校验上。

你在监控大屏最前端看到的是「控制台转圈、登录变慢」，真正的病根却可能远在机房里的一块慢盘上。

**判断一个组件值不值得把监控、冗余和演练资源拉满，看的不是它一年出几次事，而是它出事时的爆炸半径。**

单台计算节点上的 `libvirt` 崩了只影响这台机器上的几十台虚机，而三件套的故障半径是整个平台。

要把数据库和消息队列出故障时完全不同的外在症状彻底分清，最省力的办法是先看清一条创建请求在控制面里到底怎么流转，尤其是「同步转异步」那条分界线落在哪里。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    R["1. 客户端发起请求<br/>（先过 Keystone 鉴权）"] --> W1["2. 第一次写 MariaDB<br/>写入初始态 BUILD"]
    W1 --> Q["3. 投递 RabbitMQ<br/>同步转异步边界"]
    Q --> EX["4. 执行者消费处理<br/>（Nova/Neutron/Cinder）"]
    EX --> W2["5. 第二次写 MariaDB<br/>更新终态 ACTIVE/ERROR"]

    W1 -.->|"失败①：无法落库"| F1["HTTP 5xx 请求被拒绝<br/>（无脏记录）"]
    Q -.->|"失败②：派发或消费中断"| F2["HTTP 202 返回成功<br/>虚机永远停在 BUILD"]
    W2 -.->|"失败③：回写状态失败"| F3["最危险：底层资源已占用<br/>数据库却仍停在 BUILD"]

    classDef norm fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef fail fill:#44475a,stroke:#ff5555,color:#f8f8f2
    class R,W1,Q,EX,W2 norm
    class F1,F2,F3 fail
```

图 1 创建类请求穿过 Keystone、MariaDB 与 RabbitMQ 的双次落库链路与三类失败分叉

如上图所示，一条创建类请求在整条链路里访问了一次 Keystone、两次 MariaDB 和一次 RabbitMQ，而真正的「同步转异步边界」恰好卡在第 3 步 RabbitMQ 派发环节上。

在消息扔进队列之前，客户端还在同步等待 HTTP 响应；一旦 API 把初始记录写进数据库并认为消息已交接完毕，它就会立刻返回 `202 Accepted`，后续动作全交给后台异步执行。

从这个边界出发，你还能立刻推导出不同类型请求对两类依赖的差异：创建和删除类请求同时依赖数据库与消息队列；而查询类请求几乎只读数据库，根本不经过消息队列。

这直接解释了控制面排障里最重要的一条症状分野：数据库第一次写入失败（失败①），用户看到的是干脆利落的「请求报错被拒」；队列派发或消费者中断（失败②），用户看到的却是令人迷惑的「接口返回成功，但虚机一直不动」。

最隐蔽也最危险的是失败③：动作已经派发且执行器真的在宿主机上建好了虚机或占用了 IP，但第二次回写数据库时撞上 Galera 切换或死锁，结果平台账本停留在 `BUILD` 或 `ERROR`，底层真实资源却已经存在，变成无人认领的幽灵占用。

记住这条「数据库管『知道』、消息队列管『做到』」的链路地图之后，我们按请求流经的先后顺序，从离用户最近的 Keystone 一路拆到离状态最近的 MariaDB/Galera。

## Keystone：从 UUID 到 Fernet，把校验从路径变成能力

作为所有请求的第一道门禁，Keystone 回答三个核心问题：你是谁（认证，Authentication）、你在哪些项目里拥有什么角色（授权身份，Role Assignment），以及你要找的 Nova、Neutron、Cinder 在什么地址上（服务目录，Service Catalog）。

要真正看懂 Keystone 的运维特性，最好的入口是它那条颇有启发性的令牌（Token）演进史。

最早的第一代是 UUID 令牌：Keystone 生成一个 36 字符的随机字符串存进数据库，用户拿着它调 API，每个服务端再拿着它回 Keystone 查库验真。

这个方案实现朴素、撤销也简单（删掉数据库里那一行即可），但它埋下了一个致命的扩展性炸弹：全平台每秒哪怕有几千个服务间内部调用，每一次都要绕回 Keystone 查一次数据库。

Keystone 承受的校验压力并不是跟「用户数」成正比，而是跟「全平台 API 调用总频次」同阶。

为了卸下这个热点负担，Folsom（2012 年 9 月）引入了第二代 PKI 令牌：Keystone 用 X.509 私钥把用户、角色和整张服务目录签成一段自包含的数据，各服务端拿公钥本地验签即可。

表面上看回源查库消失了，可两个新麻烦立刻冒出来：一是令牌体积膨胀到约 8 KB，动辄撞破 Web 服务器默认的 HTTP 请求头缓冲上限；二是令牌不再落库，想提前撤销只能靠周期性分发证书吊销列表（CRL，Certificate Revocation List），而同步延迟窗口内被禁用的旧令牌依然有效。

Kilo（2015 年 4 月）短暂尝试过压缩版的 PKIZ，但真正完成架构跃迁的是同一周期引入、并在 Mitaka（2016 年 4 月）成为默认的第四代 Fernet 令牌。

Fernet 放弃了沉重的非对称签名与内嵌服务目录，改用对称密钥（AES 加密加 HMAC 签名）把关键身份载荷压缩到了约 250 字节，而且完全不落库，服务端只需持有同一套密钥以及一张极小的吊销事件列表就能完成校验。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    T1["2011 起：UUID 令牌<br/>36 字符 · 每次回源查库<br/>删记录即可撤销"] --> T2["2012 Folsom：PKI<br/>约 8 KB · 公钥本地验签<br/>易撞 Header 上限与 CRL 延迟"]
    T2 --> T3["2015 Kilo：PKIZ<br/>仅做压缩<br/>未解决撤销本质"]
    T3 --> T4["2016 Mitaka 默认：Fernet<br/>约 250 字节 · 不落库<br/>对称密钥同步成为命门"]

    classDef tk fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class T1,T2,T3,T4 tk
```

图 2 Keystone 四代令牌格式的演进与校验路径变迁

**从 UUID 到 Fernet 的演进本质，是把鉴权校验从「每个请求必须请示发证机关的路径」，改造成「密钥在手即可独立验真的能力」。**

路径压力会随集群流量线性炸裂，而本地密码学计算能力不会。

不过复杂性从来不会凭空消失，它只是从数据库迁移到了密钥管理上。

你可以把 Fernet 密钥仓库想象成印制门禁芯片卡的母版，所有 Keystone 节点必须始终拿着完全一致的一组密钥文件。

在生产集群里，密钥轮换一般由定时任务只在一台指定的主控制节点上调用 `keystone-manage fernet_rotate` 完成，再同步分发给其余节点，同时配合 `[fernet_tokens] max_active_keys`（默认保留 3 把密钥）：

```bash
# 仅在主控制节点执行轮换，并确保同步至其余所有 Keystone 节点
$ keystone-manage fernet_rotate --keystone-user keystone --keystone-group keystone
$ ls -l /etc/keystone/fernet-keys/
-rw------- 1 keystone keystone 44 Dec 16 03:00 0
-rw------- 1 keystone keystone 44 Dec 16 02:00 1
-rw------- 1 keystone keystone 44 Dec 16 03:00 2

# 核对集群多节点密钥文件校验和完全一致（防止随机鉴权失败）
$ sha256sum /etc/keystone/fernet-keys/*
```

这三把密钥分别承担着清晰的角色：编号最大的 `2` 是当前用来签发新令牌的主密钥（primary key），`1` 是仍可用于验证旧令牌的次密钥（secondary key），`0` 是下一轮轮换时准备覆写的预备槽位（staged key）。

假如某台 Keystone 节点因为同步脚本失效漏掉了一轮轮换，或者因为误操作在多台节点上同时执行了 `fernet_rotate`，立刻就会制造出一种极难排查的诡异故障。

负载均衡把登录请求送到节点 A 签发令牌后，紧接着下一步业务请求被路由到节点 B 时，B 手里根本没有对应的主密钥，直接吐出 `401 Unauthorized`（`The request you have made requires authentication`）。

在监控曲线上这看起来很像偶发的网络抖动或用户脚本写错了密码，真正的根因却纯粹是密码学母版漂移。

讲完认证再看授权与服务目录。

OpenStack 的授权模型和 Kubernetes 有着鲜明的对比：在 [[云原生/Kubernetes核心原理与架构/06 API Server 安全与准入防线——认证、RBAC 授权、Webhook 与 CEL 策略|API Server 安全与准入防线]] 中，RBAC 裁决全部收敛在 API Server 一处，改一条规则全局生效。

而在 OpenStack 里，Keystone 只管颁发「带角色的身份」，至于这个角色到底能不能执行 `volume:create` 或 `os_compute_api:servers:create`，裁决权被下放给了每个服务自己的 `policy.yaml`（早期叫 `policy.json`）。

举个例子，假设你想把某个只读运维角色允许查看但禁止删除虚拟机，就需要去修改 Nova 对应的策略文件，而不是在 Keystone 里改一个全局表：

```yaml
# /etc/nova/policy.yaml 示例：下放到服务侧的细粒度 RBAC 策略
"os_compute_api:servers:show": "role:reader or role:member or role:admin"
"os_compute_api:servers:delete": "role:admin or (role:member and project_id:%(project_id)s)"
```

这种分权设计让各服务能按自身资源语义灵活定义规则，代价则是跨服务审计权限时得把几十份策略文件拼起来核对，且调整权限往往需要逐服务分发并确认生效。

服务目录则是另一处常被低估的放大器。

目录数据就保存在 Keystone 数据库表里，只要误改了某条 `internal` 端点的地址（比如把它错填成了计算节点内网解析不通的公网域名），所有服务间调用就会瞬间超时。

而且报错日志全都散落在 Nova、Cinder、Neutron 这些下游「迷路的地方」，Keystone 自己反而风平浪静。

因此任何修改目录的操作都必须留存旧值，改完立刻用 `openstack endpoint list` 核对，并实际登录一台计算节点发起一次服务间调用验证连通性。

至于生产里常听到的「令牌风暴（Token Storm）」，通常发生在批量作业集中启停、监控高频全量轮询或下游重试雪崩的瞬间。

应对手段的关键就落在了各服务的 `[keystone_authtoken]` 配置段里：

```ini
# /etc/nova/nova.conf 片段：开启 memcached 校验缓存挡住回源风暴
[keystone_authtoken]
www_authenticate_uri = http://keystone.internal:5000
auth_url = http://keystone.internal:5000
memcached_servers = ctrl-01:11211,ctrl-02:11211,ctrl-03:11211
token_cache_time = 300
service_token_roles_required = true
```

这段配置里最关键的是 `memcached_servers` 和 `token_cache_time`：有了 `keystonemiddleware` 的 `auth_token` 缓存层，短时间内的重复令牌校验直接命中 `memcached`，不再回源打扰 Keystone。

同时还要配合另外三道闸门：确认全集群跑在 Fernet 而非遗留 UUID；有意识地权衡 `[token] expiration`（默认 3600 秒）——调长能减压但拉长了被禁用账号的存活窗口，调短则相反；对批量自动化脚本做限速与错峰。

在部署形态上，Keystone 进程本身无状态，多实例前置负载均衡即可横向扩展，真正的可用性依赖全部集中在四件外部状态上：Galera 数据库（挂了就无法签发新令牌，全平台鉴权停摆）、Fernet 密钥仓库（漂移会导致随机验签失败）、`memcached` 缓存（挂了只是回源变多导致延迟劣化，不等于全挂）以及外部 LDAP/SAML 身份源（故障会导致联合账号登录失败，因此务必验证本地管理员账号仍有独立登录路径）。

顺带提醒一句，负载均衡对 Keystone 的健康检查必须打到真实的 v3 令牌校验接口，而不能只探 TCP 端口：进程僵死或工作队列打满时端口照样能握上手，只会把正常流量继续送给一具僵尸。

## RabbitMQ：oslo.messaging 模型、队列积压与断连风暴

跨过 Keystone 门禁、API 把初始记录写进数据库之后，请求就来到了决定「异步动作能不能真的跑起来」的第二件基础设施：RabbitMQ。

OpenStack 的服务间异步通信统一由 `oslo.messaging` 库（2014 年在 Icehouse 周期由早期各服务自带的 RPC 模块整合定型）负责封装，底层默认对接 AMQP 0-9-1 协议。

在进入故障分析之前，你必须先分清 `oslo.messaging` 跑在 RabbitMQ 上的两类流量、四种语义。

第一类是 RPC，又细分为 `call`、`cast` 和 `fanout`：`call` 是同步等待应答的远程调用（例如 `nova-api` 问调度器要目标主机，调用方会阻塞在临时的 `reply` 队列上等结果）。

`cast` 是单向投递（例如 `nova-api` 确认目标节点后向 `compute.<host>` 发启动指令，丢进队列就不再等待）；`fanout` 是向同名服务全部实例广播一份。

这三类 RPC 默认使用持久化的队列和消息。

第二类是 Notification（事件通知），例如虚机状态变更、云盘创建完成时往 `notifications` 主题发出的事件，专门喂给 Ceilometer 遥测或审计系统。

这里藏着一个极其容易踩的认知误区：**Notification 队列默认是非持久化的，属于「发后即忘」，一旦 RabbitMQ 重启，期间产生的遥测和审计事件就会永久丢失——这是设计使然，并不是丢消息缺陷。**

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant API as "nova-api"
    participant RMQ as "RabbitMQ Broker"
    participant SCH as "nova-scheduler"
    participant NC as "nova-compute"
    participant SUB as "遥测/审计消费者"

    API->>RMQ: "RPC call（topic: scheduler）"
    RMQ->>SCH: "投递调度请求"
    SCH-->>RMQ: "结果写入 reply_xxx 队列"
    RMQ-->>API: "返回选中计算节点 node-03"
    API->>RMQ: "RPC cast（topic: compute.node-03）"
    API-->>API: "HTTP 202 返回调用方"
    RMQ->>NC: "投递异步启动虚机任务"
    NC--)RMQ: "Notification（非持久化，发后即忘）"
    RMQ--)SUB: "转发状态事件（Broker 重启即丢）"
```

图 3 oslo.messaging 中 RPC call、cast 与 Notification 的通信流转时序

从上图中不难看出，为什么 OpenStack 一直没有用 [[中间件/Kafka/01 Kafka 全局架构——Broker、Topic、Partition 与消息流转|Kafka 全局架构]] 里的 Kafka 来替代 RabbitMQ 做主干总线。

Kafka 是日志型流系统，擅长按位移回放和多方重复消费同一份事件流（所以遥测管道确实用过它）。

而 OpenStack 的 RPC 要的是点对点竞争消费、低延迟 `reply` 应答以及消费确认后立即删除消息的经典队列语义，语义匹配远比技术新旧更重要。

顺着图 3 里的队列命名规则，你也能一眼看穿一个中型 OpenStack 集群为什么动辄冒出上千个队列。

服务启动时会自动按规则声明队列：全局主题队列如 `scheduler`、`compute`，定向投递到某台主机的 `compute.<host>`，广播派生的 `compute.fanout`，以及应答和通知队列 `reply_<uuid>`、`notifications`。

队列总数大致等于「服务主题数 + 在线主机数 × 每主机队列数 + fanout 队列数」，几百台计算节点的集群上千队列完全是常态。

需要注意的是，当某台计算节点下线退役或修改了主机名，原本属于它的持久化主机队列不会自动消失，而是变成堆着死消息却再无消费者的「孤儿队列」。

因此定期核对「Broker 队列清单」与「在线服务 × 在线主机清单」是否一致，是排查 RabbitMQ 内存缓慢泄露的基本功。

再往下深挖一步，在线上真正让无数团队反复栽跟头的，往往藏在 `oslo.messaging` 对 `call` 与 `cast` 这两种语义的边界处理上。先看 `call` 同步调用：调用方把请求丢进目标队列后，会带着唯一的 `msg_id` 在本地监听 `reply_<uuid>` 队列，并受 `rpc_response_timeout`（默认 60 秒）约束。

一旦下游 `nova-scheduler` 或 `nova-compute` 因为慢查询、GC 停顿或队列排队超过 60 秒没来得及回话，调用方就会抛出 `MessagingTimeout` 异常，但那条消息其实早就躺在队列里或者已经开始执行了。假如上层接口或运维脚本把这个超时误判成「对方根本没收到」，直接盲目重发一次同样的 `call`（比如申请端口或扣减配额），而接收端又没针对请求 ID 或状态机前置条件做好幂等去重，就会制造出重复分配或脏数据。

反过来看 `cast` 异步投递，因为发完立刻返回 `202 Accepted`，它倒是逼着调用方从架构上用 `task_state` 去追终态，不至于原地干等；但它的另一面是静默失联：如果消息在 RabbitMQ 投递之后，消费端抛出了未捕获异常或进程恰好遭遇 OOM 被杀，调用方永远收不到显式报错，记录就这么永远停在 `BUILD` 或 `deleting` 上等着巡检来收尸。

除了超时假失败，同步 `call` 还会顺带制造臭名昭著的 `reply` 队列风暴。在早期实现里，每发一次 `call` 都要临时声明一个用完即删的独占应答队列，高并发创建时 Broker 光处理队列创建和销毁的元数据同步就会把 CPU 吃满；现代 `oslo.messaging` 虽已改成进程级复用的 `reply_<uuid>` 队列，并配合 `rabbit_transient_queues_ttl`（默认 1800 秒）兜底过期清理、用 `direct_mandatory_flag` 在找不到目标消费者绑定时立刻退回 `MessageUndeliverable` 而非傻等 60 秒超时，但一旦服务进程频繁崩溃重启，残留的孤儿 `reply_*` 队列加上迟到回包打空引发的退信日志，依然会在 Broker 上掀出一波内存与元数据尖峰。

理解了通信模型，再来看 RabbitMQ 在 OpenStack 生产环境里最容易爆雷的两大机制：集群脑裂与连接风暴。

在单节点形态下，队列内容默认只存在创建它的那一个节点上，节点宕机队列就不可用。

过去十多年里，OpenStack 生产集群普遍使用经典镜像队列（Classic Mirrored Queue，2011 年 RabbitMQ 2.6 引入）：主节点写入、镜像副本同步，节点之间靠 `epmd`（4369 端口）和分布式端口（25672 起）互联。

不过经典镜像队列在网络分区（脑裂）场景下的一致性非常脆弱。

RabbitMQ 提供过几种分区策略：`ignore` 放任两边各写各的，恢复时必然数据打架；`autoheal` 事后强选一边胜出并丢弃另一边队列里的消息；社区在 OpenStack 官方文档里长期推荐的是 `pause_minority`——一旦发现自己落入少数派分区，立刻主动暂停拒服，宁可牺牲部分可用性也不制造双主脑裂。

为了从根本上修掉经典镜像队列的同步缺陷，RabbitMQ 3.8（2019 年）引入了基于 Raft 共识协议（底层机理详见 [[中间件/ETCD/02 Raft 共识协议——选举、日志复制与安全性|Raft 共识协议]]）的仲裁队列（Quorum Queue）。

仲裁队列要求每次写入必须获得多数派节点确认，网络分区时少数派自然无法推进写入；3.9 版（2021 年）正式废弃经典镜像队列，4.0 版（2024 年）更是将其彻底移除。

今天的 `oslo.messaging` 已经支持开启仲裁队列，升级 RabbitMQ 大版本前务必确认存量集群跑的是哪一种队列形态。

不过，把存量生产集群从经典镜像队列迁往仲裁队列，绝不是改一行 `rabbit_quorum_queue = true` 重启服务那么轻松，这背后摆着五笔实打实的选型与割接代价。第一笔是语义限制：仲裁队列强制持久化并要求在每个副本磁盘保留 Raft 日志段，它不支持传统独占（exclusive）临时队列，因此像 `reply_*`、`fanout` 这类瞬态应答或广播队列通常仍保持非镜像经典队列，真正应该迁上仲裁队列的是 `compute`、`scheduler`、`conductor` 等承载业务任务的长生命周期持久化队列。

第二笔是写延迟与磁盘 `fsync` 敏感度：经典镜像队列在部分调优配置下还能靠异步节奏瞒过慢盘，而仲裁队列遵循 Raft 协议，每一条入队消息都必须由 Leader 写盘并获得多数派副本确认落盘后才返回应答。在 3 节点集群里（仲裁队列严格要求 3 或 5 等奇数节点，3 节点容忍 1 台宕机、5 节点容忍 2 台），如果控制节点共享了高延迟机械盘或与 Ceph、数据库争抢 IO，小消息高频 RPC 的 P99 延迟会肉眼可见地拉长，甚至诱发 Raft 心跳超时与频繁切主。

第三笔是中毒消息与磁盘水位保护：仲裁队列的一个显著红利是可以通过 `delivery-limit` 限制异常消息被反复重投打死消费者的次数（防止一条毒丸消息在工作线程间循环弹射），但它也会把尚未消费的积压写进本地 WAL 日志，如果队列监控失灵任由消息无限堆积，磁盘打满的速度会比预期更快。

第四笔也是割接现场最容易踩爆的一笔：**RabbitMQ 绝不允许把一个已经存在的经典队列名原地修改成仲裁队列**，新代码启动时只要尝试用 `x-queue-type: quorum` 重新声明同名旧队列，Broker 就会立刻拒绝并抛出 `PRECONDITION_FAILED - inequivalent arg 'x-queue-type'` 异常导致服务反复崩溃。因此正式迁移必须安排在可控维护窗口里：提前停掉对应服务、确认旧队列里在途消息清空或已做好处置、显式删除旧经典队列后再带着 `rabbit_quorum_queue = true`（以及配套的 `amqp_durable_queues`）启动服务重建新队列。

下面是一段面向现代 OpenStack 集群的 `[oslo_messaging_rabbit]` 关键参数参考：

```ini
# /etc/nova/nova.conf 片段：开启仲裁队列并抑制重连洪峰
[oslo_messaging_rabbit]
rabbit_quorum_queue = true
heartbeat_timeout_threshold = 60
heartbeat_in_pthread = true
rabbit_retry_interval = 2
rabbit_retry_backoff = 4
rabbit_retry_max = 30
```

这段配置里有两个非常关键的工程细节：一是 `heartbeat_in_pthread = true`，它把 AMQP 心跳帧收发挪进了独立的原生操作系统线程里，避免业务侧 Eventlet 协程卡顿时连心跳都发不出去；二是把重试间隔和指数退避拉长（`rabbit_retry_interval`、`rabbit_retry_backoff`），防止集群瞬断后成百上千个进程在同一秒里同时砸门。

如果说分区脑裂是年度级的深水炸弹，那么队列积压、消费者掉线与连接重连风暴，就是 OpenStack 运维几乎每周都会碰到的日常硬仗。

`oslo.messaging` 是按「服务进程」建长连接的，几百台计算节点乘上各控制面服务的多进程工作线程，再加上通知发布与订阅通道，很容易在 RabbitMQ 上堆出数千条 TCP 连接和上万条信道（Channel）。

这不仅逼着你把操作系统文件描述符 `nofile` 和 Erlang 进程上限调到数万量级，更怕遇到心跳超时诱发的连环雪崩。

试想一条经典的事故链：AMQP 默认心跳间隔为 60 秒，一旦某个计算节点 CPU 饥饿或 DNS 解析卡住导致协程阻塞，Broker 日志里就会刷出 `missed heartbeats from client, timeout: 60s` 并单方面踢断连接。

如果此时恰好赶上 RabbitMQ 整体重启或核心交换机闪断，全平台几百个服务进程立刻在默认 1 秒内同时重连并重新声明队列，刚恢复的 RabbitMQ 瞬间就被连接洪峰压垮，陷入「刚起来又被打死」的死循环。

一旦线上的现象变成「查询虚机列表正常，但所有创建、迁移、挂卷操作要么返回 202 卡死、要么直接报 RPC Timeout」，你的第一站就是下面这组只读诊断命令：

```bash
# 1. 队列四要素：总消息数、就绪待消费、已投递未确认、活跃消费者数
$ rabbitmqctl list_queues name messages messages_ready messages_unacknowledged consumers
name                    messages  messages_ready  messages_unacknowledged  consumers
compute.node-03         482       482             0                        0
scheduler               1204      890             314                      3

# 2. 排查是否有网络分区（脑裂）与内存/磁盘告警
$ rabbitmqctl cluster_status
$ rabbitmq-diagnostics memory_breakdown

# 3. 核对连接状态，观察是否有海量重连或阻塞（blocking/blocked）
$ rabbitmqctl list_connections user peer_host state channels | head -n 20
```

读懂这几行输出，你几乎能在一分钟内把 RabbitMQ 的故障切成四种清晰病理：

- 看到 `compute.node-03` 的 `messages_ready` 高达 `482` 但 `consumers` 为 `0`：这根本不是 RabbitMQ 自身坏了，而是 `node-03` 上的 `nova-compute` 进程挂了、卡死了或者心跳断连掉了线，消息无人认领，第一动作是登录 `node-03` 查服务日志和进程状态。
- 看到 `scheduler` 的 `messages_unacknowledged` 高达 `314` 且 `consumers` 正常为 `3`：消费者明明活着且已经领走了消息，却迟迟回传不了 ACK，九成是下游瓶颈（比如数据库慢查询或锁等待）拖死了处理线程，或是 `prefetch` 配置过大。
- 看到 `messages_ready` 持续单调上涨、连接状态里批量出现 `blocked`：生产速率长期盖过消费速率，或者内存水位踩到 40% 红线、磁盘余量跌破阈值触发了流控，Broker 主动捂住了所有发布端的嘴，导致 API 调用集体挂起。
- 看到某个队列深度像锯齿一样忽高忽低剧烈震荡：消费者在反复断连重连，重点排查心跳超时、green thread 阻塞和节点网络丢包。

这里必须特别交代一条极易误判的边界：**RabbitMQ 在 OpenStack 里只是「协作的信道」，而不是「可靠的事务账本」。**

`oslo.messaging` 默认没有通用的死信重放队列，如果一条 RPC 消息在消费端抛出异常失败，RabbitMQ 不会帮你无限重放来保证最终成功，最终自愈靠的是各服务自己的状态机与周期对账任务。

因此发现积压后盲目重启整个 MQ 集群或者强行执行 `purge_queue` 清空队列，不仅解决不了下游瓶颈，还会把上层处于 `BUILD` 状态的虚机推进信号彻底抹掉。

而且还要提前预期恢复后的「余震」：MQ 刚恢复联通的那几分钟，失联期间积压的持久化 RPC 消息会被集中消费，立刻向数据库和调度器打出一波写入尖峰，因此恢复后务必分批放行客户端并紧盯消化速率。

## MariaDB Galera：认证式复制、脑裂与热点死锁如何改写状态

聊完负责「派动作」的 RabbitMQ，我们继续沿着图 1 往下走，进入真正保管全平台「权威状态」的 MariaDB/Galera 集群。

先交代一下数据库版图：整套 OpenStack 虽然只共用一套 MariaDB/Galera，但内部依然严格按服务拆库，`keystone`、`glance`、`neutron`、`cinder` 各占一库互不相通。

唯独 Nova 是个特例，从 Ocata（2017 年）引入 cells v2 架构后，它自己就拆成了三个库：`nova_api` 存放全局路由、配额和规格，`nova` 存放某个 cell 内的实例表，`nova_cell0` 专门接收连调度都没通过的失败实例记录。

表规模上，Nova 主库有上百张表，Neutron 数十张，Keystone 二十张上下；在运行多年的万级虚机规模集群里，`instances` 加上历史事件与审计关联表很容易涨到千万行量级。

这也是为什么版本升级时的 `db_sync` 大表 `ALTER TABLE` 迁移动辄耗时数十分钟，绝不能随便放在业务高峰期执行。

底层存储引擎毫无悬念是 InnoDB（单机事务与行锁原理详见 [[中间件/MySQL/MySQL架构与底层原理/01 MySQL 全局架构——一条 SQL 的完整生命周期|MySQL 全局架构]]）。

真正决定 OpenStack 控制面故障性格的，是生产环境几乎标配的 Galera 同步多主复制架构（通过 wsrep 接口集成）。

传统的 [[中间件/MySQL/MySQL架构与底层原理/10 Binlog 与主从复制——数据同步的底层传动链|MySQL 主从复制]] 是单主异步的：主库本地提交完立刻回复客户端，再把 binlog 异步传给从库慢慢回放，主库挂了可能丢掉最后几秒事务。

而 Galera 走的是另一种世界观——**认证式复制（Certification-based Replication）**：集群里每个节点都是平等主节点，一个事务在写节点本地执行完毕准备提交时，wsrep 会把它的变更打包成一个写集（Write-set），连同全局序号广播给所有成员。

各个节点各自独立检查本地认证索引，确认这个写集和此前已经通过的事务没有行级冲突，多数派点头后才允许真正提交。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant C1 as "nova-api 节点 1"
    participant C2 as "nova-api 节点 2"
    participant W1 as "Galera 写节点 A"
    participant W2 as "Galera 节点 B"
    participant W3 as "Galera 节点 C（慢盘抖动）"

    C1->>W1: "事务 T1：扣减项目 quota_usages 行"
    C2->>W2: "事务 T2：同时扣减同一行配额"
    W1->>W2: "广播 T1 write-set（全局序号 #101）"
    W1->>W3: "广播 T1 write-set"
    W2->>W1: "广播 T2 write-set（全局序号 #102）"
    W2->>W3: "广播 T2 write-set"
    Note over W1,W2: "认证比对：T1 通过提交，T2 冲突回滚报错 Deadlock"
    W3-->>W1: "接收队列积压，广播 FC_PAUSE 流控暂停"
    W1-->>C1: "wsrep_flow_control_paused 上升，写入集体变慢"
```

图 4 Galera 认证式复制的并发冲突回滚与流控（Flow Control）传导时序

从上图中不难看出，认证式复制本质上就是把乐观并发控制搬到了集群层。

站在 [[分布式架构/分布式系统原理与协议/02 CAP 定理深度解析|CAP 定理深度解析]] 的角度看，Galera 选择了用同步复制换取顺序一致与故障不丢已提交数据，但也实打实地背上了三笔很容易打崩 OpenStack 控制面的技术账单。

第一笔账单是仲裁丢失与脑裂（Split-Brain）导致的控制面冻结。

假设三节点集群突然断掉了一台，剩下两台还能维持多数派（Quorum，集群状态仍为 `Primary`），平台正常读写；可要是网络分区导致三台里只剩孤零零一台（或者三台互不连通），孤立节点就会立刻把自己切入 `Non-Primary` 状态并拒绝所有写入。

此时所有服务连初始 `BUILD` 记录都写不进去，整个平台的记账能力瞬间归零——这和我在 [[中间件/Ceph/03 Monitor 与集群地图——Paxos、Quorum 与 MON 运维|Ceph MON 与集群地图]] 中剖析过的 Monitor 失去 Quorum 冻结是完全同构的。

恢复时最怕手滑做错引导：如果整个集群完全掉线需要冷启动重建，必须逐台检查数据目录下的 `grastate.dat` 文件里的 `seqno` 序列号和 `safe_to_bootstrap` 标记，找到持有最新事务序号的那一台执行引导。

绝不能在两个分区同时强行拉起引导（bootstrap），否则就会造成双边各自写入的真脑裂，后续人工合并数据几乎是噩梦。

第二笔账单是流控（Flow Control）与 SST 全量快照传输把单点慢放大成全集群慢。

图 4 右侧展示了最典型的连锁反应：只要节点 C 因为磁盘抖动或跑了个全表备份导致回放队列涨超阈值（`gcs.fc_limit`），它就会向全集群广播暂停写入信号。

于是健康的节点 A 和 B 也不得不踩刹车迁就最慢的节点 C，应用侧看到的是一整片 API 超时，看起来很像「全库慢查询泛滥」，其实罪魁祸首只是那一个慢节点。

更糟糕的是，如果节点 C 掉线太久，缺口超过了环形缓冲 `gcache.size` 的覆盖范围，重新入群时就走不成轻量增量转移（IST，Incremental State Transfer），只能退化成全量快照传输（SST，State Snapshot Transfer）。

在 `mariabackup` 执行 SST 的窗口里，负责捐赠数据的节点也会脱离集群同步，原本三节点的集群实际只剩两个节点在顶着，再坏一台就会直接丢仲裁冻结，因此合理调大 `gcache.size` 是 Galera 运维的第一条纪律。

把流控拖垮整个 OpenStack API 的传导链拆细到六跳，你就会明白为什么一个节点的慢盘能伪装成全平台雪崩。第一跳，集群内所有节点的写入写集都会涌入每个成员的接收队列（可用 `wsrep_local_recv_queue` 观察），再由各自的 `wsrep_applier_threads`（旧名 `wsrep_slave_threads`）并行回放落库。

第二跳，一旦节点 C 碰到硬盘抖动、在业务时段跑全量备份打满 IO，或者遇到需要锁表刷盘的大表 DDL，回放线程就消化不了源源不断涌来的写集，`wsrep_local_recv_queue` 开始单调飙升。第三跳，当队列深度撞上阈值 `gcs.fc_limit`（Galera 默认常在 `16` 起步，部分版本会按集群节点数缩放）时，节点 C 立刻向整个复制组广播一条 `FC_PAUSE` 流控暂停指令。

第四跳，健康且明明很闲的主写节点 A 收到 `FC_PAUSE` 后，被迫在提交复制阶段踩下死刹车，直到节点 C 把接收队列消化回落到 `gcs.fc_limit * gcs.fc_factor`（常见 `fc_factor` 为 `0.5` 或 `1.0`）以下并广播 `FC_CONT` 才会恢复，这期间 `wsrep_flow_control_paused` 会迅速攀升到接近 `1.0`（意味着节点近百分百的时间都卡在干等）。

第五跳，主写节点 A 上的并发事务迅速撑满 `nova-api` 和 `neutron-server` 的 SQLAlchemy 连接池，原本处理 RabbitMQ 消息的消费者线程也卡死在回写状态这一步，导致 RabbitMQ 侧的 `messages_unacknowledged` 同步拉高。第六跳，上层 HTTP 请求撞上网关超时触发客户端批量自动重试，放大数倍的流量重新砸向 Keystone 和 API，监控大屏上瞬间同时红遍数据库、消息队列和网关 5xx 三个面板。

面对流控，生产上最常见也最危险的反模式是「图省事把 `gcs.fc_limit` 直接调成几千」——这只是把刹车线剪断了，并不会让节点 C 的磁盘变快，反而会让节点 C 欠下的事务日志无限越滚越大，一旦超出 `gcache.size` 甚至不得不退化成高危的 SST。正确止血路径永远是先查各节点的 `wsrep_local_recv_queue_avg`、`wsrep_local_send_queue_avg` 与磁盘 `iostat` 锁定慢节点，优先停掉非紧急备份或慢任务；若需对节点 C 做临时维护隔离且确认其余两台健康，可按预案受控设置 `wsrep_desync=ON` 暂时脱离流控投票并尽快修复硬件，避免拖死整座控制面。

第三笔账单是多写冲突死锁与热点行锁等待。

即便没有节点宕机，OpenStack 自己就有几张闻名遐迩的并发热点表：Nova 的配额占用表 `quota_usages`（同一项目批量创建虚机时疯狂争抢同一行预留与扣减）、Neutron 的子网 IP 分配表 `ipallocations`（大量虚机同时落进同一子网抢地址），以及 Placement 的资源库存表。

如果前端负载均衡把写入流量同时撒向多个 Galera 节点，图 4 里 T1 和 T2 的冲突就会高频爆发，输掉认证的事务被当场回滚，应用日志里满屏都是 `WSREP detected deadlock/conflict and aborted the transaction`。

再加上某个升级 DDL 或大查询一旦持锁不放，其他请求撞上 InnoDB 默认 50 秒的 `innodb_lock_wait_timeout`，客户端感受到的就是「卡死整整 50 秒然后报错失败」。

这正是为什么绝大多数生产 OpenStack 部署，尽管底层装的是 Galera 多主集群，前端负载均衡却刻意采用「单写节点 + 备用故障切换（HAProxy single-writer）」的姿态。

只把写连接池指给一个节点，避免无谓的跨节点写集冲突，其余节点只用来分担读或随时热备接管。

当然，写节点切换的瞬间依然会产生秒级断连和在途事务回滚；如果读写分离了，还会撞上「刚在写节点 A 提交完，紧接着从读节点 B 查不到」的短暂异步应用延迟。

对于创建后立即回读的关键路径，可以按需开启 `wsrep_sync_wait` 做因果读校验，但绝不要图省事全局打开，否则全集群的读延迟都会显著抬头。

碰到数据库疑似拖累控制面时，排查顺序必须坚持「先集群层、后单机锁与慢查询」，否则流控和锁等待会互相伪装让你白跑冤枉路：

```sql
-- 第一步：确认集群完整性、本节点是否 Synced，以及流控与认证冲突是否飙升
SHOW STATUS WHERE Variable_name IN (
  'wsrep_cluster_size',
  'wsrep_cluster_status',
  'wsrep_local_state_comment',
  'wsrep_flow_control_paused',
  'wsrep_local_cert_failures'
);

-- 第二步：排除集群层异常后，查连接数与正在持锁不放的长事务
SHOW STATUS LIKE 'Threads_connected';
SELECT trx_id, trx_state, trx_started, trx_query
FROM information_schema.innodb_trx
ORDER BY trx_started ASC LIMIT 10;
```

读这份结果时盯死几个关键信号：`wsrep_cluster_size` 必须等于预期节点数，`wsrep_cluster_status` 必须是 `Primary`，`wsrep_local_state_comment` 必须是 `Synced`。

一旦 `wsrep_flow_control_paused` 持续升高，马上顺着查是哪台节点在慢盘、跑备份或者正在做 SST；确认集群稳当之后，再看 `Threads_connected` 有没有逼近上限，或者 `innodb_trx` 里有没有一条跑了几分钟不提交的长事务卡住了 `quota_usages` 这类热点行。

同时记得核对几个最关键的 `my.cnf` 底座参数：`binlog_format` 必须固定为 `ROW`（Galera 硬性要求），`innodb_flush_log_at_trx_commit` 建议保持 `1` 与同步语义配套，`wsrep_applier_threads`（旧名 `wsrep_slave_threads`）可按 CPU 核数适当调高以加速并行回放。

**记住，热点行冲突和流控都不是靠「给 SQL 加索引」能解决的，排查顺序千万不能反。**

除了数据库自身，应用侧的 SQLAlchemy 连接池配置也常常成为隐形推手。

MariaDB 默认 `max_connections` 只有 151，不妨按一个 200 台计算节点的集群算一笔账：控制面十几个服务各有若干工作进程，加上几百台计算节点和网络代理，每个进程的默认 `max_pool_size`（常见为 5 至 10）再叠加 `max_overflow`（常见为 10 至 50），故障重连或并发洪峰时瞬间就能把连接数推上数千。

所以生产部署除了要把 `max_connections` 调高到数千，还必须在应用侧把连接回收周期 `pool_recycle` 设得小于数据库空闲超时和前面 HAProxy/VIP 的连接超时，否则应用会从池里捞出一条早已被中间层悄悄掐断的死连接，吐出经典的 `MySQL server has gone away`。

整条超时链也得按从外到内的余量排好：应用层 HTTP 请求超时 > 数据库锁等待超时（50 秒）> 连接池获取超时，确保底层先放弃回滚，绝不要让数据库都已经回滚了上层还在傻等。

最后别忘了一个高危错觉：「Galera 有三份实时副本，是不是就可以不用备份了？」

恰恰相反，多副本防的是硬盘损坏，防不了逻辑误操作——一条手滑执行错的 `DELETE` 会在认证通过后瞬间同步到全部三个节点。

生产上依然必须定期从非写节点或低负载节点跑 `mariabackup` 物理备份，并开启 binlog 归档支撑时间点恢复（PITR，注意 Galera 复制本身不依赖 binlog），而且定期做一次完整的恢复演练。

## 四种组合故障的判据矩阵与「先状态、后动作」恢复流程

把前面三节的原理攒齐之后，现在我们直接回到最考验功力的一线故障现场：当控制面突然抽风、用户群里同时炸出「报错」「创建卡死」「删不掉」各种投诉时，你怎么迅速把病根锁死到 Keystone、RabbitMQ 还是 MariaDB，甚至判断是不是两者同时坏了？

关键就在于我们在图 1 里确立的那套四段证据链，把数据库与消息队列的四种组合故障收拢进下面这张判据对照表里。

| 组合故障场景 | 典型 API 与查询症状 | 虚机状态机与资源真相 | 关键排查证据 | 第一处置顺序 |
| :--- | :--- | :--- | :--- | :--- |
| DB 异常、MQ 正常 | 创建、删除、查询大多返回 HTTP 5xx / 连接失败 / 超时 | 第一次写入被拒，通常无新增脏记录；存量虚机照跑 | `wsrep_cluster_status`、连接数、锁等待、`Deadlock` 日志 | 先恢复 Galera 多数派、连接上限或解除长事务锁 |
| MQ 异常、DB 正常 | 查询列表正常，但创建、挂卷、迁移返回 202 后一直不动 | 初始态 `BUILD` 已落库，但动作未派发或无消费者推进 | `rabbitmqctl list_queues` 中 `consumers=0`、`ready` 堆积、流控 `blocked` | 先恢复 MQ 集群与掉线消费者，严禁盲目重试创建 |
| DB 与 MQ 同时异常 | 部分请求报错失败，部分返回成功却永远停在中间态 | 前后半段同时断裂，极易出现「底层已占资源但 DB 未更新」 | 两边健康状态均异常；同时存在大量 `BUILD` 与 `ERROR` | 坚持「先恢复 DB 状态记录能力，再恢复 MQ 动作派发」 |
| DB 与 MQ 均正常 | API 返回正常且消息无堆积，但操作结果不符合预期 | 调度失败落入 `cell0` 或执行器本地报错转 `ERROR` | `nova-compute` 日志、`virsh` 域状态、网络/存储后端 | 排除控制面依赖，沿链路下沉到数据面与配置核查 |

读这张表时，有一条极具威力的快筛线索值得单独圈出来：创建和删除类请求同时依赖数据库与消息队列，而查询类请求几乎只读数据库不碰消息队列，所以只要出现「查询虚机列表飞快且正常，唯独创建、迁移、挂卷集体卡死」，矛头几乎可以直接指向 RabbitMQ 队列与消费者侧。

为了避免排查时被最表层的现象带偏，你还得对四个常用判据的可信度心里有数：

- 可信度最低的是「HTTP 请求是否返回错误」，它只能证明同步段（图 1 第 1 至第 3 步）有没有顺利交棒，完全看不见后台异步执行到底成没成。
- 可信度中等的是「数据库记录是否停在 `BUILD`」，因为这既可能是 MQ 没派出去（失败②），也可能是执行器干完活回写 DB 时撞上死锁或切换（失败③）。
- 可信度较高的是「队列积压与消费者存活状态」，它直接反映异步派发通道通不通。
- 可信度最高、最接近事实真相的，永远是「底层真实资源（计算节点 `libvirt` 域、Neutron 端口、Cinder 卷）到底有没有被创建和占用」。

因此，在真实排查里，最稳妥的做法是把服务心跳、数据库、消息队列和真实资源放在一起，严格按链路顺序交叉取证：

```bash
# 按「服务 -> 数据库 -> 消息队列 -> 底层资源」顺序交叉采集（全部只读）
$ openstack compute service list && openstack network agent list
$ mysql -e "SHOW STATUS LIKE 'wsrep_%'; SHOW STATUS LIKE 'Threads_connected';"
$ rabbitmqctl list_queues name messages messages_ready messages_unacknowledged consumers | awk '$2>0 || $5==0'
$ virsh list --all | grep instance-    # 登录疑似执行节点，核对真实虚机是否存在
```

这段命令专门过滤出了消息数大于零或者消费者归零的异常队列，同时紧跟着核对数据库 wsrep 与目标节点的真实域列表。

这样跑一轮下来，图 1 里的三种失败分叉就无所遁形。

不妨具体走一遍失败③——「已派发但状态未更新」——在生产现场最容易酿成的连环事故。

假设某天下午 Galera 写节点发生网络抖动触发了 HAProxy 切换，就在切换的那几秒钟里，业务方正好发起了一次创建虚机的请求。

请求早就过了 RabbitMQ，`nova-compute` 也在目标计算节点上顺利向 Neutron 拿了端口、向 Cinder 挂了卷、并调用 `libvirt` 把 KVM 虚机拉起来了；可当它最后一步回写数据库把状态更新成 `ACTIVE` 时，撞上了写节点中断。

结果在 MariaDB 的 `instances` 表里，这台虚机依然刺眼地停留在 `BUILD` 或被标成了 `ERROR`，同时它的配额账本也一直挂着「已分配」。

此时如果运维人员或者用户想当然地以为「没建成功」，直接做了下面两个错误动作之一，就会立刻把小问题放大成大事故：

- 反例一：RabbitMQ 积压或消费者失联期间，业务方反复重试「创建虚机」。每一次重试都会在 MariaDB 里老老实实多写一条 `BUILD` 记录并扣减一笔配额，结果队列还没修好，数据库里反而先堆出几百条僵尸任务，把配额账本撑爆并严重干扰后续定位。
- 反例二：控制面恢复之后，运维人员急着「清零异常」，不核对底层实际资源就直接批量删除 `BUILD` 状态记录，或者直接原样重放失败请求。前者会把已经建好的真实虚机、端口和云盘变成无人追踪的黑户，后者则会制造双份资源冲突。

记住一个核心判断：控制面异常影响的首先是「不能变」，而不是存量业务「不能用」。

也正因为控制面异常破坏的是状态一致性，所有救援与变更都必须遵循下面这张流程图里的恢复次序。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["告警触发<br/>立即暂停扩容/迁移/疏散变更"] --> B["第一步：确认故障域<br/>Keystone / Galera / RabbitMQ"]
    B --> C["第二步：先恢复状态层<br/>修复 Galera 多数派与 Keystone"]
    C --> D["第三步：再恢复消息通道<br/>修 MQ 仲裁与分批放行重连"]
    D --> E["第四步：观察积压消化速率<br/>严防重连风暴与 DB 尖峰"]
    E --> F["第五步：双向状态对账<br/>比对 DB BUILD 记录与底层真实资源"]
    F --> G{"真实资源是否已占用？"}
    G -->|"已占用"| H["补齐/修正状态或安全回收资源"]
    G -->|"未占用"| I["清理无效中间态记录并释放配额"]
    H --> J["恢复完毕并更新故障预案"]
    I --> J

    classDef warn fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef act fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef endn fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class A,B warn
    class C,D,E,F,G act
    class H,I,J endn
```

图 5 控制面依赖故障下「暂停变更 -> 先状态后动作 -> 双向对账」的恢复流程

如上图所示，整套流程里最反直觉却也最保命的有两步。

第一步是**在控制面没恢复健康之前，必须主动按下「暂停变更」键，甚至连宿主机失联后的虚机疏散（evacuate）和重建都要先缓一缓**。

因为疏散与恢复本身也是依赖数据库和消息队列的控制面写请求（宿主机失联与 Fencing 决策详见 [[SRE/CVM集群可靠性工程/04 宿主机失联——故障检测、Fencing、Masakari 与恢复决策|宿主机失联与恢复决策]]），在控制面带伤时强行发起疏散，只会制造出「疏散请求已提交却卡死在半路」的二次混乱。

另一处反直觉的是「两者都坏时先修数据库、再修消息队列」，以及恢复后的「分批放行重连与双向对账」。

只有状态记录能力先稳住了，队列恢复后集中消化出来的积压任务才不会再次制造出海量失败③；也只有分批放行客户端重连，才不会让恢复那一瞬间的洪峰把刚爬起来的 RabbitMQ 和 Keystone 再次压垮。

在日常运营里，把这套应急纪律前移成预防体系其实并不难，关键上限、监控指标、升级顺序与巡检周期都在下面这张三件套运维基线表里汇总好了。

| 组件 | 易爆默认上限与过期项 | 立即告警指标（可用性边界） | 趋势告警指标（提前量） | 升级顺序与巡检周期 |
| :--- | :--- | :--- | :--- | :--- |
| MariaDB / Galera | `max_connections` 默认 151；`gcache.size` 偏小；备份与 PITR binlog | `wsrep_cluster_size` 缩减、非 `Primary`、节点脱离 `Synced` | `wsrep_flow_control_paused`、慢查询斜率、锁等待与连接数水位 | 第 1 顺位升级（先 db 后服务，逐台滚动等 IST）；每日核状态、每月恢复演练 |
| RabbitMQ | `nofile` 文件描述符、Erlang 进程上限、内存 40% / 磁盘阈值、心跳 60s | 集群网络分区（脑裂）、`blocked` 流控状态、核心队列 `consumers=0` | `messages_ready` 与 `unacked` 持续斜率、重连次数、孤儿队列数 | 第 2 顺位升级（留意经典镜像队列 4.0 已移除）；每月核对孤儿队列 |
| Keystone | Fernet 密钥轮换一致性、内部/公网 TLS 证书、令牌 TTL（3600s）、服务密码 | v3 真实鉴权接口探活失败、5xx 率突增 | 校验延迟 P99、Fernet 密钥年龄与节点 SHA-256 差异、证书到期 <30 天 | 第 3 顺位升级（先于所有其他 OpenStack 服务）；每周核密钥与证书到期 |

这里还要单独强调一条铁律：升级顺序必须严格执行「MariaDB/Galera → RabbitMQ → Keystone → 其他业务服务」。

数据库必须第一个升，是因为几乎所有 OpenStack 服务升级的第一步都要跑数据库 Schema 迁移（例如 `keystone-manage db_sync`），新代码依赖新表结构，库没升服务启动即崩；Galera 本身则必须逐台下线、升级、等 IST 追平确认 `Synced` 后再动下一台，任何时刻都要保住多数派。

此外，表中列出的「会过期的东西」——尤其是内网 `internal` 端点的 TLS 证书、Fernet 密钥以及各服务配置里的数据库、MQ 和 Keystone 密码——是控制面最冤枉的一类故障源。

它们平时完全隐形，过期瞬间全平台瘫痪，而且爆炸症状（鉴权失败、连接重置）和根因（某个日期到了）隔着十万八千里。

正确的做法是把所有会过期的资产登记成清单，到期前 30 天发预警、前 7 天升级告警，并且在预发环境定期做一次真正的「停节点、重启 MQ、掐 Keystone」拔线演练。

没演练过的预案与没验证过恢复的备份一样，都只是心理安慰；至于如何用采集器把上述指标接入监控大屏与告警规则，我们会在第 12 篇和 [[SRE/指标/02 指标数据模型与采集——vmagent 与 Prometheus 协议|vmagent 与 Prometheus 协议]] 中进一步展开。

## 总结

在今天这篇文章中，我为你详细讲解了 OpenStack 控制面三件套——Keystone、RabbitMQ 和 MariaDB/Galera——各自的核心机制、放大代价与典型故障，并沿着创建请求的「同步转异步边界」把队列积压、分区脑裂与认证式复制死锁如何影响 API 返回与虚拟机状态彻底串了起来。

回顾整篇文章，我们一共立住了三条保命的控制面铁律。

第一，三件套是全平台的公共路径，监控分级、容量冗余与升级顺序（数据库 → 消息队列 → Keystone → 业务服务）必须永远跟着爆炸半径走；哪怕只是内网证书过期或 Fernet 密钥漂移，都能引发全平台级别的连环瘫痪。

第二，遇到控制面异常时，务必学会用「请求返回、状态推进、队列与消费者、底层真实资源」四段证据链交叉定位，严格区分「DB 写入失败被拒」「MQ 断连导致返回 202 却不动」以及最危险的「已执行占资源但 DB 未回写」三种状态分叉，并用「查询正常唯独创建卡死」作为直指消息队列的快筛线索。

第三，控制面带伤时先按下暂停变更键（包括暂停疏散与重建），恢复时坚持「先稳状态层与多数派、再分批放行重连、最后做记录与真实资源的双向对账」，绝不把盲目重试和暴力删记录当作修复手段。

搞定了控制面这三根中枢支柱，在下一篇文章 [[云原生/OpenStack/03 虚拟化地基——KVM、QEMU 与 libvirt|03 虚拟化地基——KVM、QEMU 与 libvirt]] 中，我们将下沉到计算节点的数据面现场，看看 `nova-compute` 究竟是如何把规格、镜像、云盘与网卡拼装成一份 `libvirt` domain XML，并一步步驱动 QEMU 与 KVM 把真正的虚拟机拉起来的。

## 参考资料

1. OpenStack Keystone 官方文档（Fernet 令牌、密钥轮换与政策策略）：https://docs.openstack.org/keystone/latest/
2. OpenStack oslo.messaging 官方配置文档（RPC、Notification 与心跳参数）：https://docs.openstack.org/oslo.messaging/latest/configuration/
3. OpenStack High Availability Guide（RabbitMQ 分区策略与 Galera 高可用）：https://docs.openstack.org/ha-guide/
4. RabbitMQ 官方文档，*Quorum Queues* 与经典镜像队列迁移指南：https://www.rabbitmq.com/docs/quorum-queues
5. RabbitMQ 官方文档，*Memory and Disk Alarms* 与诊断工具：https://www.rabbitmq.com/docs/alarms
6. MariaDB 官方知识库，*Galera Cluster System Variables*（wsrep、IST/SST、gcache 与流控）：https://mariadb.com/kb/en/galera-cluster-system-variables/
7. Galera Cluster 官方技术文档（Codership 认证式复制与仲裁机制）：https://galeracluster.com/library/documentation/
