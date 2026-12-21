---
title: "07 状态存储与乐观并发——Kubernetes 如何使用 etcd、ResourceVersion 与 Watch Cache"
date: 2026-12-16
tags: [Kubernetes, 云原生, API Server, 分布式系统, 存储引擎]
keywords: [etcd, ResourceVersion, ModRevision, OCC, WatchCache, cacher, 410Gone, BOOKMARK, ConsistentListFromCache, WatchList]
aliases: [状态存储与乐观并发, Kubernetes 如何使用 etcd, Watch Cache 与 ResourceVersion]
---

# 07 状态存储与乐观并发——Kubernetes 如何使用 etcd、ResourceVersion 与 Watch Cache

**摘要：**

当请求闯过认证、授权与准入防线后，API Server 必须把集群状态稳妥落进唯一的持久化账本 etcd，并在高并发场景下扛住上千个控制器的密集读写。本文首先与 `ETCD 专栏` 划清分工边界，不重复 Raft 共识选举与 bbolt 底层页结构细节，而是专注剖析 Kubernetes 控制面如何消费 etcd 的线性一致、MVCC 版本号、事务与 Watch 语义，顶住大规模集群下的读放大与写放大。文章依次拆解 API Server 作为唯一客户端的键空间布局 `/registry`、二进制 Protobuf 存储格式与 `EncryptionConfiguration` 静态加密封装，揭示 `Node Lease` 与 `Event` 聚合机制如何从对象设计源头压低写入载荷；深入推演 Kubernetes 为何坚决不用分布式悲观锁，而是把 etcd `ModRevision` 直接映射成 `metadata.resourceVersion`，借助原子 CAS 事务实现 `409 Conflict` 乐观并发控制、退避重试、`/status` 分离与分片降冲突；随后剖开 API Server 内部 `cacher` 的 `store` 索引与环形缓冲双层结构，算清单条 etcd Watch 流如何扇出给上千个控制器、冷启动回源与多实例间无状态重连机制；最后讲透历史版本压缩引发的 `410 Gone` 断流恢复、`BOOKMARK` 水位推进，以及现代 Kubernetes 用 `ConsistentListFromCache`（KEP-2340）、B-tree 缓存分页快照与流式 `WatchList`（KEP-3157）消除强一致大 List 穿透 etcd 与 OOM 尖峰的完整演进，为后续理解客户端 Informer 缓存体系打下坚实的存储底座。

## 划清边界：API Server 与 etcd 之间的分工

今天我和你分享的主题是：Kubernetes 的状态存储与乐观并发机制，也就是控制面究竟如何围绕 etcd 构建高并发状态读写体系。

在上一篇文章 [[云原生/Kubernetes核心原理与架构/06 API Server 安全与准入防线——认证、RBAC 授权、Webhook 与 CEL 策略|API Server 安全与准入防线]] 中，我们已经看着一个 HTTP 请求闯过了认证、授权与准入控制三道门卫；接下来只要最后再往前迈出一步，它就会穿过 `RESTStorage` 存储适配层，真正变成一条写入底盘的数据。

在深入这条路径之前，我们需要先划清一道内容边界。关于 etcd 内部 Raft 共识算法的 Leader 选举、日志复制、PreVote 机制，以及 WAL 预写日志、bbolt B+ 树和 MVCC 存储引擎的具体磁盘实现，属于存储基础设施本身的纵深领域，你可以在 [[中间件/ETCD/00 专栏导览|ETCD 专栏]] 中找到全套完整剖析。

而在今天的文章里，我们站在 Kubernetes 架构设计的视角，只聚焦一个更贴近控制面核心的问题：既然 Kubernetes 把整座集群的所有期望状态与当前状态全都托付给了 etcd 这一个分布式键值账本，那么 `kube-apiserver` 究竟向 etcd 要了哪几样核心语义，又如何在不打穿底盘的前提下，支撑起成千上万个控制器、调度器和节点同时并发读写呢？

要回答这个问题，必须先看清一条写死在代码结构里的铁律：**在整个 Kubernetes 集群中，有且只有 `kube-apiserver` 这一个组件被允许直接连接 etcd。**

无论是负责把 Pod 调度上节点的 `kube-scheduler`、运行着几十个控制循环的 `kube-controller-manager`、分布在几千台机器上的 `kubelet`，还是外部部署的各类 Operator 与 `kubectl` 命令行工具，全都没有直接触碰 etcd 2379 端口的权限。

为什么不能让各组件自己直连 etcd 读写呢？原因绝不仅仅是为了图省事，而是以下三条架构底线共同决定的。

第一条底线是入口安全与协议统一。所有对账本的修改都必须经过前一篇讲过的认证、RBAC 授权、准入控制与 OpenAPI Schema 校验，如果允许控制器绕开 API Server 直接写 etcd，安全防线瞬间形同虚设；同时多版本 API（例如用旧版结构读写新版对象）的转换和静态落盘加密也全部收口在 API Server 内部完成。

第二条底线是语义屏蔽与存储解耦。外部组件只认抽象的资源 URL 和 `resourceVersion` 字符串，完全不需要知道底层键路径长什么样、数据是用 JSON 还是 Protobuf 序列化，更不需要各自实现一遍 Raft 故障转移和压缩重连协议。

第三条底线是遏制连接爆炸与读放大。假如集群里跑着 3,000 台节点的 `kubelet` 和上百个自定义 Operator，每个组件都各自往 etcd 建几十条 Watch 长连接，etcd 瞬间就会被数十万条 gRPC 流和海量重复全量读取压垮；而把所有流量收拢进 API Server 后，etcd 面对的连接数永远只与 API Server 实例数乘以资源种类数成正比。

为了让你直观感受这层「单入口漏斗」在读、写两条路径上的截然不同，我把控制面组件、`kube-apiserver` 与 etcd 集群之间的拓扑关系画成了下面这张图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    subgraph CONSUMERS["成千上万个并发消费者"]
        KL["3000 个节点 kubelet"]
        CM["kube-controller-manager"]
        SCH["kube-scheduler"]
        OP["Operator / kubectl"]
    end

    API["kube-apiserver（唯一 etcd 客户端）<br/>承载认证、准入、并发控制与 Watch Cache"]
    ETCD["etcd 集群（3 或 5 节点 Raft）<br/>唯一持久化账本"]

    KL -->|"LIST / WATCH / Status 汇报"| API
    CM -->|"LIST / WATCH / Reconcile 写入"| API
    SCH -->|"LIST / WATCH / Bind 写入"| API
    OP -->|"REST / Watch"| API

    API -->|"每类资源仅 1 条 gRPC Watch 流<br/>挡住 99% 读放大"| ETCD
    API -->|"写请求与 CAS 事务穿透<br/>必须走 Raft 多数派落盘"| ETCD

    classDef comp fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef api fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef etcd fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class KL,CM,SCH,OP comp
    class API api
    class ETCD etcd
```

图 1 kube-apiserver 作为唯一 etcd 客户端收拢连接并形成读写不对称隔离

从上图中不难看出，正是因为 API Server 把守住了唯一入口，etcd 在读、写两个方向上承受的压力完全是不对称的。**API Server 的内存缓存挡住了绝大部分并发读放大，但每一次真实状态写入仍必须穿透到 etcd 完成 Raft 多数派落盘。**

也正因为写入完全无法被缓存消除，任何一条写入路径上的瓶颈都会沿着调用链原封不动传导到控制面顶端：当集群磁盘抖动导致 `etcd_disk_wal_fsync_duration_seconds` P99 耗时升高时，API Server 侧的写请求占用并发席位的时间会同步拉长，紧接着表现为 `kubectl apply` 超时、APF 排队返回 `429`，甚至触发 `kube-controller-manager` 选主租约续期失败而发生重启抖动。因此在大规模集群排障时，对比读写直方图永远是最快的一刀：如果写延迟全面飙高而内存读依然很快，问题多半压在 etcd 磁盘 `fsync` 或节点网络往返上。

说到写入底噪，这里必须顺手澄清一个在技术圈流传极广的误区：很多资料会把 Kubernetes 里的 `Lease` 对象（`coordination.k8s.io/v1`）当成 etcd 原生的 TTL 租约机制。

其实并不是这样。etcd 的原生 Lease 确实是绑定在连接上的轻量 TTL 对象，但 Kubernetes 里的 `Lease` 只是一个借用了租约概念的普通 API 对象，它一样被序列化成一条普通的键值对存进 etcd，每次 kubelet 每 10 秒续租一次、控制面组件选主抢占一次，都要实打实地穿过 API Server 走完一次 Raft 多数派写入与 Watch 扇出。

即便如此，Kubernetes 从 v1.14 起还是专门把节点心跳从 `Node` 对象拆进了极小的 `Node Lease` 对象里。道理非常简单：一个大型节点的 `Node` 对象动辄携带几十个 Condition 和几百 KB 的已拉取镜像列表，每次心跳都把几百 KB 写进 WAL 并扇出给成百上千个监听者，立刻就能把磁盘和网卡拖死；而拆分成只有几百字节的 `Lease` 对象后，单次写入体积直接降了两个数量级——在 3,000 节点的集群里，光心跳一项就产生每秒 300 次写入，对象的大小形状直接决定了集群的规模天花板。同样为了压低高频写入底噪，从 v1.19 起普及的 `events.k8s.io/v1` 也会把同一来源的重复故障事件聚合成单条带 `count` 计数的对象，配合 API Server 默认 1 小时的 `--event-ttl` 自动清理，避免探针反复抖动时把主库写入通道直接淹没。

也正因为 Kubernetes 需要同时向存储层索取「线性一致性读、高可用容错、基于全局递增版本号的可重放 Watch、以及原子级比较交换事务」这四样硬能力，所以「能不能把 etcd 换成 MySQL 或 ZooKeeper」在架构上几乎走不通。

ZooKeeper 的 Watch 是一次性触发的，触发和重新注册之间必然存在漏事件的窗口，且默认只保顺序一致读；而普通主从 MySQL 既没有围绕全局单调递增序号构建的前缀流式重放能力，异步复制也扛不住强一致控制回路的幻读要求。只有把状态彻底绑定在 etcd 的语义模型上，后面的一切并发控制与缓存加速才有落脚点。

## 从 API 对象到键值对：/registry 键空间、Protobuf 与存储编码

既然所有资源最终都要写进 etcd，那么一个平时在 `kubectl` 里看起来层次分明的 YAML 对象，落到扁平的 etcd 键值数据库里到底变成了什么模样？

当你通过 API Server 创建一个对象时，HTTP 路径里的 GVR（Group-Version-Resource）会在 `RESTStorage` 的通用框架 `GenericStore` 中被映射成一个固定格式的层级键路径。它的标准拼接规律可以概括为：

`/registry/<group>/<resource>/<namespace>/<name>`

不过，在真实集群的 etcd 里，为了兼容早期历史和减少高频键前缀的长度，这个公式有几处你必须亲自验证过的细节差异。我们可以直接在控制面用 `etcdctl` 带上证书，扫一遍 `/registry/` 下面的真实键值分布：

```bash
$ ETCDCTL_API=3 etcdctl --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key \
  get /registry/ --prefix --keys-only | head -n 10
/registry/apiregistration.k8s.io/apiservices/v1.apps
/registry/clusterrolebindings/cluster-admin
/registry/configmaps/kube-system/coredns
/registry/deployments/default/nginx-web
/registry/events/default/nginx-web.182f4a9c
/registry/leases/kube-node-lease/worker-01
/registry/minions/worker-01
/registry/pods/default/nginx-web-6b4f8c9d7-x2k9p
/registry/services/endpoints/default/kubernetes
/registry/services/specs/default/kubernetes
```

把上面这十行真实输出逐条看下来，你会立刻发现四条极具工程意味的键空间规律。

第一，核心资源组（Core API Group，即 `apiGroups: [""]`）和部分早期内置组（如 `apps` 下的 `deployments`）为了缩短前缀，会省略 `<group>` 这一段，直接写成 `/registry/pods/default/nginx-web-...`；而后期引入的扩展资源和 CRD 则会保留完整组名，例如 `/registry/apiregistration.k8s.io/apiservices/...`，避免不同 API Group 下出现同名资源互相撞车。

第二，集群级资源（Cluster-Scoped）没有所属命名空间，路径里自然省掉 `<namespace>` 这一节，直接由资源名接对象名，例如 `/registry/clusterrolebindings/cluster-admin`。

第三，这里藏着两个著名的历史遗留特例：代表节点的 `Node` 对象在 etcd 里的前缀并不是 `/registry/nodes/`，而是沿用了 Kubernetes 2014 年早期从 Borg 借鉴来的旧称呼 `/registry/minions/worker-01`；而 `Service` 在存储层则被拆成了 `/registry/services/specs/<ns>/<name>` 与 `/registry/services/endpoints/<ns>/<name>` 两个子前缀，方便在只查询 Service 定义时不必把庞大的端点列表一起扫出来。

第四，**把键路径按照「资源类型 → 命名空间 → 对象名」的层级顺序拼接起来，其实是为了精准迎合 etcd 底层 B+ 树的有序前缀扫描与前缀 Watch 能力。** 当你要执行 `kubectl get pods -n default` 时，API Server 只需要向 etcd 发起一次 `/registry/pods/default/` 的前缀范围查询；而当 API Server 启动内置的 Pod 缓存同步器时，它也只需要发起一条监听 `/registry/pods/` 前缀的 gRPC Watch 流，就能把全集群所有命名空间下的 Pod 增删改事件一网打尽，根本不需要全库扫表。

搞清楚了 Key 的排布，我们再看一眼 Value 里到底存了什么。

如果你好奇地执行上面那条 `etcdctl get` 命令并把 Value 直接打印到终端，看到的往往是一堆夹杂着可读字段和二进制乱码的字符：

```bash
$ ETCDCTL_API=3 etcdctl --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key \
  get /registry/pods/default/nginx-web-6b4f8c9d7-x2k9p --print-value-only | hexdump -C | head -n 6
00000000  6b 38 73 00 0a 0c 0a 02  76 31 12 06 50 6f 64 12  |k8s.....v1..Pod.|
00000010  92 09 0a a8 01 0a 1e 6e  67 69 6e 78 2d 77 65 62  |.......nginx-web|
```

盯住第一行开头的四个十六进制字节 `6b 38 73 00`，翻译成 ASCII 字符正是 `k8s\x00`。这是 Kubernetes 内部用于识别二进制 Protobuf（Protocol Buffers）编码格式的魔数头（Magic Header），紧跟在后面的则是类型元数据 `v1`、`Pod` 以及紧凑编码后的完整对象字节流。

为什么 Kubernetes 默认不用你在 `kubectl` 里见到的 JSON 来持久化内置对象呢？答案是一笔非常实在的性能账：在万级 Pod 规模的集群里，一次全量 List 或高频 Watch 扇出动辄涉及几十 MB 对象的编解码，而 Protobuf 序列化后的体积通常比 JSON 小 30% 到 50%，反序列化速度则快出 5 到 10 倍。

不过这里也存在一个明确的例外边界：对于用户动态注册的 CRD（CustomResourceDefinition），由于 API Server 在编译二进制时并不存在它们对应的 Go Protobuf 结构体定义，因此 CRD 对象在 etcd 里依然是以纯 JSON 格式存储的，这也是大量 CRD 集群更容易吃满存储空间和 CPU 序列化预算的原因之一；当你想要临时排查某个内置对象的存储内容时，往往需要把取出来的十六进制流剥掉前 4 字节魔数头后交给 `protoc --decode_raw` 才能看清字段编号和数值。

而且不管客户端当年提交对象时用的是 `apps/v1beta1` 还是 `apps/v1`，**API Server 遵循「Hub-and-Spoke」转换原则，在 etcd 里永远只持久化唯一指定的存储版本（`storageVersion`）。** 所有对外暴露的多版本读取与写入，都在 API Server 进出 etcd 的那一瞬间经过内部无损转换器实时完成。

也正因为所有序列化与反序列化全都在 API Server 进出存储层的那一跳收口，Kubernetes 才得以在存储链路上透明地挂载静态加密层（`EncryptionConfiguration`）：

```yaml
apiVersion: apiserver.config.k8s.io/v1
kind: EncryptionConfiguration
resources:
- resources:
  - secrets
  providers:
  - aesgcm:
      keys:
      - name: key-2026
        secret: <base64-encoded-32-byte-key>
  - identity: {}
```

看清上面这段配置里的顺序至关重要：API Server 写入 Secret 时，永远只用排在列表第一位的 `aesgcm` 密钥加密 Protobuf 字节流后再送进 etcd；而读取数据时，它会按照顺序尝试解码——新数据用 `aesgcm` 解密，而在配置加密之前就已经躺在 etcd 里的存量明文 Secret，则靠末尾的 `identity: {}` 兜底读出。

需要明确的是，如果不配这份 `EncryptionConfiguration`，Kubernetes 里的 Secret 在 etcd 里仅仅是包裹在 Protobuf 里的普通 Base64 编码，任何能拿到 etcd 快照文件的人都可以直接还原出明文密码；而配好加密之后，存量历史 Secret 并不会自动加密，你必须执行一次全量重放写入（例如 `kubectl get secrets -A -o json | kubectl replace -f -`）触发所有对象重新过一遍加密写入管线，并且切记千万别顺手删掉末尾兜底的 `identity` 或旧轮换密钥，否则 API Server 重启后面对没重加密的旧对象会直接解码报错。

另外在存储边界上还有两项生产级保护机制需要牢记。第一是单对象体积错配：API Server 侧的 `--max-request-bytes` 默认放宽到 `3MB`，而 etcd 服务端自身的 `--max-request-bytes` 默认却仍只有 `1.5MB`，这意味着一个 `2MB` 的巨型 ConfigMap 虽然能过得了 API Server 的入口解析，却会在落盘那一刻被 etcd 一脚踢回来；第二是按资源组分流与存储配额：通过 `--etcd-servers-overrides="/events#https://etcd-events-1:2379"`，生产大集群常常把高频产生、价值却偏低的 Event 对象单独导流到另一套独立 etcd 集群里，避免一次发布异常产生的海量 Event 把主库 `WAL fsync` 通道和 `2GB` 默认数据库配额（`--quota-backend-bytes`，官方建议上限 `8GB`）直接拖爆并触发全局只读 `NOSPACE` 锁死。

## 为什么拒绝分布式悲观锁：ResourceVersion 与乐观并发控制（OCC）

明确了对象如何落盘成键值对之后，一个更核心的分布式系统架构问题立刻摆在了面前：在 Kubernetes 集群里，同一份 `Deployment` 可能同时被运维人员用 `kubectl` 改副本数、被 HPA 控制器调整扩缩容、被 Deployment 控制器回写 `status` 状态；同一个 `Pod` 也可能同时被 `kube-scheduler` 绑定节点、被 `kubelet` 上报容器状态、被节点生命周期控制器打污点。

面对如此密集的多写端并发修改，为什么 Kubernetes 从第一天起就坚决不用「分布式悲观锁」（比如先找锁服务拿锁，改完再释放锁），而是宁愿把 `409 Conflict` 冲突暴露给客户端去不断重试呢？

其实，只要你把分布式悲观锁放进 Kubernetes 的运行模型里推演一遍，就会立刻看到四道跨不过去的死结。

第一道死结是持锁者崩溃导致的锁残留与脑裂。如果控制器 A 抢到了 `Deployment/web` 的互斥锁，还没来得及释放就因为宿主机断电挂掉了，其他组件要么干等租约 TTL 超时导致控制面卡死，要么被迫引入复杂的 Fencing Token 机制去防止假死恢复的旧持锁者覆盖新数据。

第二道死结是跨对象加锁的分布式死锁。控制面各个控制器完全独立运行，假设控制器 A 锁住了 `Deployment` 准备去改 `ReplicaSet`，而控制器 B 恰好锁住了 `ReplicaSet` 准备去改 `Deployment`，两个毫无感知的进程瞬间就会互相锁死。

第三道死结是锁服务单点与额外的网络延迟账单。每次更新前先发一次加锁请求、写入后再发一次解锁请求，平白把一次写操作的延迟和 etcd 事务压力翻成两三倍，直接砍掉大半写入吞吐。

第四道死结则是违背了控制面「读多写少、幂等调谐」的天性。绝大多数情况下，一个资源对象在同一时刻只有一两个主要管理者在改不同的字段，并发写冲突其实属于小概率事件，为了防备 1% 的碰撞而让 99% 的正常写入都去排队等锁，这笔买卖极其不划算。

因此，Kubernetes 毫不犹豫地选择了乐观并发控制（Optimistic Concurrency Control，OCC）：平时根本不加锁，假设大多数并发操作都不会撞车，你先读出对象并带走一个版本号，改完写回来的时候让存储层原子校验一下「在我修改的这段时间里，有没有别人先动过它」；如果没动过就放行写入，如果已经被别人抢先改过了，就干脆利落地返回 `409 Conflict` 让你重新读最新版再来一遍。

而用来充当这把「版本校验锚点」的，就是每个 API 对象里那个几乎无处不在的字段：`metadata.resourceVersion`。

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: nginx-web
  namespace: default
  resourceVersion: "482910"
```

这里有一个必须刻在脑海里的底层真相：**`metadata.resourceVersion` 根本不是 Kubernetes 自己额外维护的业务计数器，它就是 etcd MVCC 存储引擎里那个 key 最后一次被修改时的全局 `ModRevision` 的字符串映射。**

在 etcd 的 MVCC 模型中，每当全集群任意一个 key 发生一次写入或删除（注意在 MVCC 里删除也是追加一条墓碑记录），etcd 都会分配一个全局单调递增的 `int64` 流水号叫作 `revision`；而每个具体的 key 则会记录两个常用属性——它被创建那一刻的 `CreateRevision`，以及它最后一次被修改那一刻的 `ModRevision`（此外还有记录当前存活期内累计修改次数的 `Version`，但 Kubernetes 基本不用它）。

当 API Server 从 etcd 读出一个对象时，顺手把该 key 在 etcd 里的 `ModRevision` 转成字符串塞进 `metadata.resourceVersion`；当客户端修改完毕把对象发回给 API Server 时，API Server 在 `RESTStorage` 底层甚至没有自己写什么并发锁，而是直接把客户端带来的 `resourceVersion` 翻译成一条原生的 etcd 原子事务（Txn）：

```go
// API Server 写入路径上的 etcd CAS 事务等价逻辑
expectedRV, _ := strconv.ParseInt(incomingObj.GetResourceVersion(), 10, 64)
txnResp, err := etcdClient.Txn(ctx).
    If(clientv3.Compare(clientv3.ModRevision(key), "=", expectedRV)).
    Then(clientv3.OpPut(key, serializedProtobufBytes)).
    Else(clientv3.OpGet(key)).
    Commit()

if !txnResp.Succeeded {
    return apierrors.NewConflict(resource, name, fmt.Errorf("the object has been modified; please apply your changes to the latest version and try again"))
}
```

盯住上面这段 `Txn().If().Then().Else()` 伪代码，你就能一秒看穿 Kubernetes 乐观并发控制为什么既无锁又绝对不会发生「检查完之后、写入之前被别人插队」的竞态窗口：在 etcd 的 Raft 状态机里，这一整条 `Txn` 是作为单条日志条目经过多数派确认后在本地状态机里原子执行的。

如果 `ModRevision(key)` 依然等于客户端带过来的 `expectedRV`，新字节流立刻写入并产生一个全新的全局 `ModRevision`；只要在它之前有哪怕另一个客户端先写成功了一步，此时 etcd 里的 `ModRevision` 早就往前跳了一格，`If` 判断瞬间返回 `false`，API Server 随即向客户端抛出标准的 HTTP `409 Conflict` 响应体：

```json
{
  "kind": "Status",
  "apiVersion": "v1",
  "status": "Failure",
  "message": "Operation cannot be fulfilled on deployments.apps \"nginx-web\": the object has been modified; please apply your changes to the latest version and try again",
  "reason": "Conflict",
  "code": 409
}
```

下面这张双客户端并发写入时序图，完整还原了从同时读取、先胜后败、触发 `409 Conflict` 到重新读取并合并提交的全过程。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant CA as "客户端 A（如 kubectl）"
    participant API as "kube-apiserver"
    participant ETCD as "etcd（MVCC + Txn）"
    participant CB as "客户端 B（如 HPA 控制器）"

    CA->>API: "1. GET /deployments/web"
    API-->>CA: "返回对象（rv=100）"
    CB->>API: "2. GET /deployments/web"
    API-->>CB: "返回对象（rv=100）"
    CA->>API: "3. PUT web（携带 rv=100，改镜像）"
    API->>ETCD: "4. Txn If(ModRevision==100) Then(Put)"
    ETCD-->>API: "Succeeded=true，新 ModRevision=101"
    API-->>CA: "200 OK（rv=101）"
    CB->>API: "5. PUT web（携带过期 rv=100，改副本数）"
    API->>ETCD: "6. Txn If(ModRevision==100) Then(Put)"
    ETCD-->>API: "Succeeded=false（当前已是 101）"
    API-->>CB: "409 Conflict（the object has been modified）"
    CB->>API: "7. 重新 GET 最新对象（rv=101）并合并修改"
    CB->>API: "8. PUT web（携带 rv=101）"
    API->>ETCD: "9. Txn If(ModRevision==101) Then(Put)"
    ETCD-->>API: "Succeeded=true，新 ModRevision=102"
    API-->>CB: "200 OK（rv=102）"
```

图 2 基于 etcd 原子 CAS 事务的乐观并发控制与 409 Conflict 重试推演

如上图所示，客户端 B 在第 6 步拿到了 `409 Conflict` 后，绝对不能拿着旧的 `rv=100` 原地死循环重试（那样一万次都会继续 409），而必须重新 `GET` 一遍最新对象拿到 `rv=101`，在客户端 A 已经提交的镜像变更基础上重新合并自己的副本数修改，然后再提交。

在用 Go 编写 Kubernetes 控制器时，这个标准的「重读 → 修改 → 提交」模式几乎从来不需要你自己手写 `for` 循环，而是直接调用 `client-go` 提供的 `retry.RetryOnConflict`：

```go
err := retry.RetryOnConflict(retry.DefaultRetry, func() error {
    var deploy appsv1.Deployment
    // 关键：Get 必须在回调内部执行，每次冲突重试都要拿最新 resourceVersion
    if err := c.Get(ctx, key, &deploy); err != nil {
        return err
    }
    deploy.Spec.Replicas = ptr.To[int32](5)
    return c.Update(ctx, &deploy)
})
```

上面这段代码里最关键的一条纪律，就是 `c.Get` 必须写在回调函数内部，而绝对不能放在外部只读一次。`retry.DefaultRetry` 会按指数退避最多快速尝试 5 次（`10ms → 20ms → 40ms → 80ms → 100ms`），只拦截 `409 Conflict` 重试，遇到 `403` 或 `422` 立刻返回；一旦 5 次短重试依然冲突，说明存在持续高频争抢，此时应当直接把错误返回给控制器的 `WorkQueue` 去走长期延迟重入队，避免在原地陷入消耗 CPU 的活锁空转。

这里我还想顺手澄清两个在 API 设计与工程边界上极易混淆的问题。

第一个问题是：既然 HTTP 协议原本就有现成的 `ETag` 请求头和 `If-Match` / `412 Precondition Failed` 机制，为什么 Kubernetes 偏偏放着不用，要把 `resourceVersion` 塞进对象 `metadata` 里并返回 `409`？原因有三层：第一是原子性，版本号跟对象本体必须同属一段序列化的载荷，防止中间反代或缓存网关单独篡改 HTTP Header；第二是复用性，同一个 `resourceVersion` 既要做写前 CAS，还要当后面 List-Watch 断线续传的全局水位标，不能只活在单次 HTTP 请求头里；第三是动作语义，`409 Conflict` 明确告诉调用方「对象已被并发改过，请重读再合并重试」，而不只是一句冷冰冰的前置条件不满足。同时也要注意，客户端发起 `CREATE` 请求时禁止携带 `resourceVersion`，因为新建对象的初始版本号必须在 etcd 真正提交写入的那一微秒才会诞生，新建防重用的是 `If(CreateRevision(key) == 0)`，撞车时返回 `409 AlreadyExists`。

第二个问题则是乐观并发的工程天花板：只要冲突率越过大约 30% 的临界线，反复重读重算的 CPU 与带宽浪费就会反超分布式锁，甚至把热点对象拖进活锁。为了让集群里所有关键对象的冲突概率永远稳稳压在阈值以下，Kubernetes 在架构上刻意打出了三套组合拳来拆解冲突域。

第一拳是拆分子资源并发通道。在所有内置核心对象和绝大多数 CRD 上，用户修改期望状态的 `spec` 与控制器汇报实际状态的 `status` 被拆成了主资源与 `/status` 子资源。下面这段极简对比代码，正好说明了控制器在实战里最容易踩错的一步：

```go
// 正确：只走 /status 子资源更新状态，不触碰 spec
deploy.Status.ReadyReplicas = readyCount
deploy.Status.ObservedGeneration = deploy.Generation
if err := c.Status().Update(ctx, &deploy); err != nil {
    return err
}

// 错误：走主资源全量 Update，极易与用户的 kubectl apply 发生 409 冲突或误覆盖 spec
return c.Update(ctx, &deploy)
```

看清这两行接口调用的差别至关重要：如果控制器错误地调用了全量 `c.Update`，不仅自己缓存里的旧 `spec` 可能盖掉运维刚刚下发的新镜像配置，而且每次用户改动 `spec` 让全局 `ModRevision` 前进后，控制器汇报状态的请求也会跟着被判 `409 Conflict`；而一旦改用 `c.Status().Update` 走专门的 `/status` 子资源通道，API Server 就会只提取 `status` 区块并保留当前最新的 `spec` 语义，再配合只在 `spec` 变更时才递增的 `metadata.generation` 与控制器汇报进度的 `status.observedGeneration`，就能精确区分「用户改了配置」和「控制器刚汇报完进度」。

第二拳是高频对象分片化。早期每个 `Service` 对应唯一一个 `Endpoints` 对象，在大规模集群里成千上万个 Pod 一滚动更新，所有节点端点变化全挤在同一个 `Endpoints` 上疯狂触发 409 冲突和数百 KB 重传；从 Kubernetes v1.21 GA 的 `EndpointSlice` 起，后端列表按节点和容量上限（默认每片 100 个端点）切分成多个独立分片，把全局锁冲突降维成了节点分片级，冲突频率按分片数平方级骤降。

第三拳是字段级所有权协调。在 [[云原生/Kubernetes核心原理与架构/04 声明式 API 的真正含义——从 kubectl apply、PATCH 合并到 Server-Side Apply|声明式 API 的真正含义]] 中我们剖析过的 Server-Side Apply（SSA），更进一步把冲突检查从「整对象粗粒度」细化到了 `metadata.managedFields` 记录的「单个字段管理者」粒度，Helm 管镜像、HPA 管副本数、控制器管状态，互不踩脚。

最后还有一条必须写进开发规范的反例红线：千万不要在自己的业务数据库或外部控制器里持久化保存 `resourceVersion` 来充当「这个事件我是否已经处理过」的幂等去重标记，也绝对不能假设两个毫无关系的资源之间 `resourceVersion` 差值代表先后耗时。因为 `resourceVersion` 只是 etcd 当前账本的全局物理流水号，一旦哪天集群发生故障需要从历史快照执行 `etcdctl snapshot restore` 回退恢复，新集群的全局 `revision` 就会从快照点重新往上递增，之前外部系统存下来的历史 `resourceVersion` 甚至可能比恢复后的当前版本号还要大。要判断业务对象是不是发生了实质性变更，请老老实实使用 `metadata.uid` 搭配 `metadata.generation`。

## 扛住千级并发读与扇出：API Server 内部的 cacher 与环形缓冲窗口

讲透了写入与并发控制，接下来我们把视角翻到另一面，看一个在大型集群里更加要命的问题：读与事件扇出。

试想一下：在一个 2,000 台节点、运行着 50,000 个 Pod 的生产集群里，除了每台节点上的 `kubelet` 都在实时 Watch 调度到自己机器上的 Pod、`Node`、`Secret` 和 `ConfigMap`，控制面里还有几十个内置控制器、几百个第三方 Operator、CoreDNS、Ingress Controller 以及各路监控插件，加起来同时挂着上万条 List-Watch 请求。

如果 API Server 收到每一条 `LIST` 和 `WATCH` 请求后，都傻傻地直接穿透下去查一次 etcd、或者直接在 etcd 上开一万条 gRPC Watch 流，会发生什么后果？

一方面，哪怕每次变更只是一行几 KB 的 Pod 状态更新，etcd 的 gRPC 服务端也要在同一个事务提交瞬间复制一万份事件、序列化一万次、往一万条 TCP 连接里拼命推送，etcd 进程的内存和 CPU 会瞬间被打穿；另一方面，一旦有几十个控制器同时重连执行全量 `LIST /api/v1/pods`，etcd 里的 `bbolt` 数据库立刻要面对几十次全前缀范围扫描和几十 MB 内存对象反序列化，紧接着把同盘上的 Raft WAL `fsync` 延迟拖成一片雪花，导致全集群写操作超时。

为了把 etcd 从这种毁灭性的「读放大」和「扇出放大」里彻底解放出来，Kubernetes 在 API Server 的存储抽象层里面，悄悄塞进了一个至关重要的内存加速层：`cacher`（Watch Cache），它的核心源码就位于 `staging/src/k8s.io/apiserver/pkg/storage/cacher/` 目录。

在开启 `--watch-cache=true`（默认始终开启）后，API Server 会为每一种存储在 etcd 里的资源类型（比如 `pods`、`deployments`、`configmaps`）在自己进程内存里单独实例化一个 `Cacher` 包装对象，牢牢挡在 `RESTStorage` 与底层 `etcd3` 存储驱动之间。

需要注意一个冷启动窗口边界：在某个 `kube-apiserver` 进程刚刚重启完成后的前几秒钟里，对应的 `Cacher` 需要先从 etcd 拉完一次全量初始列表并把内部 `store` 填充就绪（即进入 `Ready` 状态）。在这段尚未追平的冷启动窗口内，如果外部控制器立刻涌入大量 `LIST` 请求，由于内存缓存还没有就绪，这些请求不得不暂时穿透回源到 etcd，这也是滚动重启多台 API Server 时必须严控并发台数、并避免在控制面刚刚重启时顺带触发全集群控制器重启的原因。

如果我们翻开 `watch_cache.go` 的核心结构，就会发现它内部其实是用下面这几块非常朴素的 Go 数据结构拼起来的：

```go
// staging/src/k8s.io/apiserver/pkg/storage/cacher/watch_cache.go 简化骨架
type watchCache struct {
    sync.RWMutex
    // 环形缓冲区：按事件顺序保存最近 N 条 watchCacheEvent
    cache      []*watchCacheEvent
    startIndex int
    endIndex   int
    capacity   int
    // 当前内存中已经同步追平的 etcd 全局 revision 水位
    resourceVersion uint64
    // 本地全量索引（cache.Indexer）：保存当前所有存活对象最新快照，服务 GET / LIST
    store cache.Indexer
}
```

结合这段结构体定义，你可以把 `cacher` 的运转机制拆成三个咬合转动的齿轮：

1. 上游唯一同步管道：每个 `Cacher` 实例在启动时，仅向底层 etcd 发起唯一一条全量 `List` 加上唯一一条持续的前缀 `Watch`（gRPC 流）。不管上游挂了十个还是十万个客户端在订阅 Pod，对 etcd 而言，每台 API Server 实例针对 Pod 永远只占这唯一一条长连接。
2. 内存双层数据结构（`watchCache`）：上游源源不断送过来的变更事件，会同步喂给内存里的 `watchCache` 结构——它内部并排摆着两样东西，一个是保存着当前所有存活对象最新完整快照的线程安全索引 `store`（`cache.Indexer`），用来在内存里极速响应 `GET` 与 `LIST` 请求；另一个则是基于固定容量数组实现的环形缓冲区（Ring Buffer），专门用来按先后顺序保存最近 `N` 条增量变更事件。
3. 下游并发扇出器（`cacheWatcher`）：每当一个外部控制器或者 `kubelet` 发起一条 HTTP Watch 请求时，`cacher` 就在自己内存里为其分配一个带独立缓冲 channel 和 goroutine 的 `cacheWatcher`。当这个客户端要求从某个旧版本（比如 `rv=18200`）继续追增量时，`cacher` 先在环形缓冲区里定位到 `18200` 之后的切片，把错过的历史事件一口气顺次塞进该 `cacheWatcher` 的 channel，接着让它无缝切入实时事件监听；每当上游 etcd 推来一条新事件，`cacher` 就在锁内推进 `resourceVersion`、更新 `store` 和环形缓冲，然后把新事件分发给所有匹配 `namespace`、`labelSelector` 或 `fieldSelector` 过滤条件的 `cacheWatcher`，经由 HTTP/2 多路复用流推送出去。

为了让你看清这三段结构是如何把一条 etcd 流变成上万条订阅流，并且怎样处理「消费太慢的拖油瓶客户端」的，我画出了下面这张 `cacher` 内部数据流图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    ETCD["etcd（/registry/pods/）<br/>每台 API Server 仅 1 条 gRPC Watch"] -->|"有序变更流"| REF["cacher 上游同步器<br/>初始化 List + 持续 Watch"]
    REF --> STORE["watchCache.store<br/>最新全量对象索引（服务 LIST）"]
    REF --> RING["watchCache 环形缓冲窗口<br/>最近 N 条事件（默认 100，服务续传）"]

    STORE -->|"rv=0 或水位对齐快照"| LISTRESP["直接内存响应 LIST / GET"]
    RING -->|"从断点 RV 回放并持续扇出"| CW1["cacheWatcher 1（过滤 ns=prod）"]
    RING -->|"从断点 RV 回放并持续扇出"| CW2["cacheWatcher 2（全集群）"]
    RING -.->|"channel 满：主动踢掉 Slow Watcher"| DROP["关闭连接，迫使客户端重新 List"]

    CW1 -->|"HTTP/2 流"| C1["控制器 A"]
    CW2 -->|"HTTP/2 流"| C2["kubelet / Scheduler"]

    classDef etcd fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef mem fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef fan fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef warn fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class ETCD etcd
    class REF,STORE,RING,LISTRESP mem
    class CW1,CW2,C1,C2 fan
    class DROP warn
```

图 3 API Server 内部 cacher 的单连接上游同步、双层内存缓存与下游扇出架构

从上图中不难看出，`cacher` 之所以能保护住整座集群，全靠两层极其巧妙的「自保隔离机制」。

第一层隔离是针对 Slow Watcher（慢消费者）的断臂求生。如果集群里有个第三方开发写的劣质 Operator，在收到 Watch 事件回调里阻塞执行耗时操作，导致它对应的 `cacheWatcher` 发送通道被很快塞满，`cacher` 绝不会傻傻阻塞在那里等它消费——否则整个环形缓冲写入指针会被这个慢客户端卡死，连带拖垮 `kube-scheduler` 和所有 `kubelet` 的实时同步。相反，`cacher` 会果断触发超时踢出机制，直接关闭这个慢消费者的 Watch 连接，逼着它稍后通过重新 `List` 追上最新进度。

第二层隔离则是环形缓冲区（Ring Buffer）的滑动窗口容量计算。

很多运维工程师以为 `--default-watch-cache-size`（默认值为 `100`）调大一点是用来缓存更多对象的，其实这是个彻底的误解。**`watchCache.store` 永远存着全部存活对象，而环形缓冲区的槽位数只决定断线客户端能回溯多少条历史事件。**

我们来算一笔非常直观的数学账：一个资源的可续传时间窗口，约等于 `环形缓冲容量 ÷ 每秒事件产生速率`。在默认容量只有 `100` 条事件时，对于平时很少修改的 `StorageClass` 来说，100 条事件能覆盖好几天；可是在一个千节点集群的发布窗口里，Pod 创建、调度、容器拉起、Ready 状态跳变每秒就能轻松飙到 500 条事件，算下来 `100 ÷ 500 = 0.2 秒`。也就是说，只要某个控制器的 TCP 连接闪断重连超过了区区 200 毫秒，它手里握着的 `resourceVersion` 就会瞬间滑出这个滑动窗口的左边界。

正因如此，在大规模生产集群中，给高频资源单独调大缓冲容量（按 `资源名[.组名]#条数` 格式配置 `--watch-cache-sizes`，例如 `--watch-cache-sizes=pods#5000,nodes#2000,events#1500`）往往比盲目加 API Server 实例更立竿见影——把 Pod 的缓冲窗口从 100 提到 5000 条，直接把容忍断连窗口从 0.2 秒拉宽到 10 秒，同时又不会像全局放大那样白白浪费低频资源的内存。不过也要牢记两处操作边界：第一，调大环形缓冲只减少 Watch 断连重拉，并不能加快全量 `LIST` 本身的序列化速度；第二，千万不要在生产集群里为了「图省事或怕缓存不一致」去设置 `--watch-cache=false`，一旦关掉内存缓存，所有控制器的 `LIST` 和 `WATCH` 会立刻直接穿透压向 etcd，几个心跳周期内就能让磁盘和连接数双双过载。

另外，在多副本高可用部署的 3 台或 5 台 `kube-apiserver` 实例之间，`cacher` 还有一层容易被忽视的负载均衡联动设计。由于每台 API Server 各自独立在内存里维护了一套 `watchCache`，它们背后盯着的却是同一套 etcd 全局 `revision` 序列，这就意味着**客户端断线重连后哪怕被四层负载均衡分到了另一台不同的 API Server 实例，只要那台实例的环形缓冲里还保留着对应版本，依然可以无缝接上 Watch 流**——所以负载均衡器千万不要对 API Server 开启会话保持（Sticky Session）。相反，如果某台实例重启上线后因为老客户端死死粘在另两台旧实例的 HTTP/2 长连接上导致负载长期失衡，还可以通过给 API Server 配置极小比例的 `--goaway-chance`（如 `0.001`）定期随机向部分长连接发送 HTTP/2 `GOAWAY` 帧，温柔地把海量 Watch 流重新洗匀分布到刚恢复的实例上。

## 410 Gone 断流恢复、BOOKMARK 事件与 ConsistentListFromCache

现在顺着刚才算出来的那笔窗口账继续往下推演：如果客户端手里的 `resourceVersion` 真的不幸落在了服务端能提供的范围之外，接下来系统里会发生什么呢？

在 API Server 侧，一共有两个地方会截断并拒绝一个带着历史 `resourceVersion` 过来的 Watch 或 List 请求：

1. 落在 `cacher` 环形缓冲区之外：客户端要求从 `rv=12345` 开始 Watch，但高并发发布已经把环形缓冲最旧的一条事件推到了 `rv=18000`（当 `cacher` 检查本地窗口边界发现目标版本早已滑出最旧槽位时，会直接拒绝；而如果客户端发的是带特定历史版本的 `LIST` 并穿透到了 etcd，则直接进入下面第二关）。
2. 落在 etcd Compaction 压缩边界之前：为了防止 MVCC 历史版本把磁盘无限撑爆，`kube-apiserver` 默认每隔 5 分钟（`--etcd-compaction-interval=5m`）会向 etcd 发起一次压缩，物理清理掉窗口之前的旧版本数据。不过在实际运维中必须留意的是，bbolt 引擎的写时复制机制决定了压缩动作只会把旧页标成可复用空闲页，数据库文件的磁盘体积并不会自动缩小，只有观察 `etcd_mvcc_db_total_size_in_bytes` 与实际在用字节数差距过大时，按「先逐台 Follower、最后再动 Leader」的顺序执行阻塞式的 `etcdctl defrag`，才能真正把碎片空间归还给操作系统（否则三节点同时碎片整理会直接丢失 Raft 多数派）。而如果请求穿透下去撞上了已被清理的 revision，etcd 会直接返回 `etcdserver: mvcc: required revision has been compacted`。

无论撞上哪一处，API Server 都无法凭空捏造中间已经丢失的事件顺序，唯一诚实的答复就是向客户端甩回一个 HTTP `410 Gone` 状态码（Status 里的 `reason` 为 `"Expired"`）：

```bash
$ kubectl get --raw "/api/v1/pods?watch=1&resourceVersion=100"
{"kind":"Status","apiVersion":"v1","metadata":{},"status":"Failure","message":"too old resource version: 100 (18420)","reason":"Expired","code":410}
```

看到这行真实的报错结构，你就能在现场一秒判断出故障到底落在哪一层：如果集群只有 `pods` 在高频报 `410` 且括号里差值只有几千条，往往是单个高频资源的环形缓冲窗口太小或者控制器消费太慢；如果是全集群所有资源同时爆发 `410`，而且 API Server 日志里伴随 `required revision has been compacted`，那通常说明 etcd 的压缩间隔被意外改得过短（或者有外部脚本提前压缩了 etcd）。

与之相对应的另一端，则是 `TooLargeResourceVersion` 报错——当你把另一个集群清单里的版本号拿过来用，或者刚做完 etcd 快照恢复导致账本版本号倒退时，客户端带着大于当前水位的版本号请求 Watch，API Server 不会傻等未来，而是直接报错退避。

一旦 `client-go` 里的 `Reflector` 收到 `410 Expired`，它会立刻执行一套标准的断流恢复三步曲：先丢弃本地过期视图，接着发起一次允许走缓存的最新全量 `LIST`（明确带上 `resourceVersion="0"`，避免拿旧版本再去撞一次 410）重建本地基线快照，最后拿着这次全量 `LIST` 响应头里返回的全新 `resourceVersion` 重新发起 `WATCH` 增量订阅。

这套自动自愈逻辑虽然保证了不丢最终一致性，但如果大集群里上百个控制器在滚动发布期间因为窗口太窄同时触发 `410`，就会立刻引爆灾难性的 `re-list` 风暴：成百上千次全量 `LIST` 瞬间并发挤占 API Server 的 CPU、网络带宽和 APF 席位，进一步拖慢事件推送，反过来让更多原本健康的 Watch 滑出窗口跟着报 `410`，形成越慢越重拉、越重拉越慢的死循环。

更有意思的是，在很长一段历史时期里，不仅高负载大集群会撞上 `410`，连极端空闲、半天没有业务变更的安静集群也会莫名其妙触发 `410` 全量重拉。

你想一下就能明白其中的原因：假设你的业务集群里有一张专门存放配置字典的 `ConfigMap` 资源，连续半个小时没有任何增删改，那么盯紧它的控制器手里记录的「最后看到的 `resourceVersion`」就会死死停在半小时前那个旧数字上；可与此同时，整个集群里所有节点的 Node Lease 心跳和各种调度 Event 却一刻不停地在推高 etcd 的全局 `revision`，API Server 的定时压缩任务也照样每隔 5 分钟准点把 5 分钟前的全局历史版本统统削掉。等到半小时后因为四层负载均衡空闲超时断开、控制器拿着那个旧版本号重连 Watch 时，等待它的迎面就是一记 `410 Gone`。

为了彻底治好这个「闲着也能掉进压缩坑」的怪病，Kubernetes 在 v1.15 引入、v1.17 正式 GA 了 Watch Bookmark（书签事件，KEP-956）机制。

它的原理朴素到令人拍案叫绝：即使某类资源（比如刚才的 `ConfigMap`）长时间没有任何真实变更，底层 etcd 也会通过周期性的 `ProgressNotify` 机制告诉 API Server 自己当前的全局进度，而 API Server 就会每隔大约一分钟（由 `--default-bookmark-interval` 控制，或结合资源活跃度调节），往所有打开了 `allowWatchBookmarks=true` 参数的 Watch 连接里塞入一条极其轻量的 `BOOKMARK` 事件：

```json
{
  "type": "BOOKMARK",
  "object": {
    "kind": "Pod",
    "apiVersion": "v1",
    "metadata": {
      "resourceVersion": "19580"
    }
  }
}
```

这条几百字节的 `BOOKMARK` 事件不携带任何业务 `spec` 或 `status` 字段，唯一的使命就是通知客户端：「到 `19580` 这个全局水位为止，你关心的资源没有任何变化，请把你本地保存的断点更新成 `19580`」。这样一来，客户端手里的断点永远紧贴着当前集群最新水位，哪怕三分钟后网络闪断重连，依然能丝滑地从 `19580` 接上增量流，再也不会因为五分钟压缩窗口而白白拉一遍几十 MB 的全量快照。需要注意的是，如果你用原生脚本手写 Watch 客户端而不是用 `client-go` Informer，千万别把 `BOOKMARK` 当成异常事件或者错误对象写入本地缓存。

不过，即使 `cacher` 和 `BOOKMARK` 已经把 `WATCH` 路径打磨得非常稳健，在 `LIST` 这一侧，Kubernetes 依然长期背负着两座压在控制面头顶的架构大山：「强一致 List 穿透 etcd 难题」与「全量大 List 引发的 OOM 难题」。

在弄明白现代 Kubernetes 是如何破解这两座大山之前，我们必须先看清客户端在调用 `LIST` 接口时，传不同 `resourceVersion` 取值所对应的三种截然不同的一致性语义。

| `resourceVersion` 与匹配参数 | 语义与一致性级别 | 传统路径由谁服务 | 现代（v1.31+ / v1.34 GA）路径及工程收益 |
| :--- | :--- | :--- | :--- |
| `resourceVersion=""`（未设置） | Most Recent：线性强一致读（保证不旧于请求发起时刻的集群最新已提交状态） | 强制绕过 Watch Cache，直连 etcd 执行 Quorum Read | 启用 `ConsistentListFromCache` 后先轻量查一次 etcd 水位，确认缓存追平后直接在 API Server 内存服务 |
| `resourceVersion="0"` | Any：任意版本（允许读到毫秒至秒级略微陈旧的缓存快照） | 直接读取 `cacher` 内存里的 `watchCache.store` | 依然走内存 `store` 直读，适合 `Reflector` 遇到 410 后重建基线 |
| 具体数值（配合 `NotOlderThan` 或 `Exact`） | 不早于该版本或精确匹配该快照版本 | 落在窗口内走缓存，否则回落 etcd，分页多页易因 `Exact` 过期报 410 | 分页列表普遍采用 `NotOlderThan` 语义，避免翻页途中因对象变更触发 410 重来 |

把目光停在表格第一行：在 Kubernetes v1.31 之前，每当一个没有配置本地缓存的组件、CronJob 脚本或者管理员的 `kubectl get pods` 发起一次不带 `resourceVersion` 的强一致 `LIST` 请求时，为了严格兑现「不能读到缓存里的陈旧数据」的线性一致性承诺，API Server 只能忍痛绕开自己内存里的 `WatchCache`，把整套全量数据老老实实从 etcd 磁盘和网络里再拉一遍。在大规模集群里，这种「每次强一致读必打穿缓存」的机制，恰恰是很多业务脚本一跑定时巡检就把 etcd 读延迟拉爆的元凶。

为了彻底消除这笔冤枉开销，Kubernetes 社区通过 KEP-2340（`ConsistentListFromCache`，v1.28 Alpha、v1.31 Beta 默认开启、v1.34 正式 GA），用一套极其优雅的数学验证闭环，把强一致 `LIST` 也拉回了内存缓存中直接服务：

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant C as "客户端（强一致 LIST rv=''）"
    participant API as "kube-apiserver（cacher）"
    participant ETCD as "etcd Leader"

    C->>API: "1. 发起强一致 LIST（未带 resourceVersion）"
    API->>ETCD: "2. 发送轻量 ReadIndex 请求（零载荷，仅问最新水位）"
    ETCD-->>API: "3. 返回当前已提交全局水位 targetRV=20500"
    API->>API: "4. 比对本地 watchCache 水位"
    alt "cacheRV >= 20500（缓存已同步至最新）"
        API-->>C: "5a. 直接从内存 watchCache.store 返回（保证线性强一致）"
    else "cacheRV < 20500（冷门资源暂无新事件推动缓存水位）"
        API->>ETCD: "5b. 在 Watch 流发送 RequestProgress 主动催促同步"
        ETCD-->>API: "6. 推送 ProgressNotify 将 cacheRV 推过 20500"
        API-->>C: "7. 缓存追平后从内存返回（超时约 3s 则安全回退直读 etcd）"
    end
```

图 4 ConsistentListFromCache 结合 ReadIndex 与 ProgressNotify 在内存完成强一致 List 的机制流程

从上图中不难看出这套设计的精妙之处：API Server 根本不需要把几十 MB 的 Pod 列表从 etcd 再拖一遍，它只需要先向 etcd 发一次只消耗几十字节的 `ReadIndex` 询问「你现在最新提交到哪一个 `revision` 了？」，拿到这个 `targetRV` 之后回头检查一下自己内存里 `watchCache` 的最新水位。

如果 `cacheRV` 已经追平甚至超过了 `targetRV`，就证明内存里的这份全量对象快照在数学上绝不旧于当前线性一致点，直接从内存秒级返回即可；即便某个冷门资源因为很久没写事件导致缓存水位暂时停在后面，API Server 也可以在现有的唯一 Watch 连接上喊一声 `RequestProgress` 催 etcd 吐出一条进度通知，把缓存水位刷齐后继续走内存服务（只有极端情况下等待超约 3 秒仍未追平，才安全兜底回源 etcd）。

而解决掉「打穿 etcd」之后，摆在面前的最后一座大山，就是单次超大 `LIST` 引发的 API Server 内存 OOM 问题。

试想一个存着 10 万个 Pod 或大体积 ConfigMap 的集群：哪怕数据都在 `cacher` 内存里，过去为了回答一次常规全量 `LIST`，API Server 也必须把这 10 万个对象一次性全部捞出来组装进一个巨大的 `PodList` 结构体，并整块序列化成上百 MB 的 JSON 或 Protobuf 字节缓冲区，不仅单次请求就能在控制面炸出几倍于原始数据体积的瞬时内存尖峰，而且客户端整包反序列化时也面临同样的 OOM 崩溃风险。

很多工程师习惯用分页参数 `limit=500` 加上 `continue` 令牌去缓解内存峰值，但传统分页在很长一段时间里存在两个鲜为人知的硬伤：第一，带着 `limit` 和 `continue` 的分页请求长期无法由普通哈希结构的 `watchCache` 服务，每次翻页都不得不穿透回落到 etcd 持有一致性快照游标，结果省了 API Server 内存却把 etcd 读压力拉高了；第二，如果在翻页间隙正好碰上五分钟压缩窗口或者使用不当的 `Exact` 匹配，分页拉到一半就会突然报 `410 Expired` 前功尽弃。直到现代 Kubernetes 版本在 `watchCache` 内部引入了基于不可变 B-tree 快照的 `ListFromCacheSnapshot` 优化后，带 `limit` 与 `continue` 的分页快照才终于可以在内存里零写锁、无碰撞地直接切页返回，而不用每一页都去惊动 etcd。

尽管如此，哪怕有了 `ListFromCacheSnapshot` 内存分页，只要客户端用的是「分批拉完所有页 → 再用最后一页的 `resourceVersion` 发起 `WATCH`」的两段式协议，依然躲不开分页期间缓存变动或连接重建的复杂状态机。为了从根本上消灭「大包组装」和「分页断流」两重弊端，Kubernetes 从 v1.27 引入 Alpha、v1.32 推进 Beta 并成为现代大规模集群防 OOM 标配的 WatchList（Streaming List，KEP-3157）彻底重构了全量初始化的数据形态。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    subgraph OLD["传统整包 LIST 路径（高内存尖峰）"]
        O1["客户端发起全量 LIST"] --> O2["API Server 内存中组装完整 PodList<br/>一次性序列化上百 MB 巨型字节块"]
        O2 --> O3["客户端整包接收并反序列化<br/>双方瞬间触发 2x-3x 内存尖峰与 GC 卡顿"]
    end

    subgraph NEW["现代 WatchList 流式初始化路径（sendInitialEvents=true）"]
        N1["客户端发起带 sendInitialEvents=true 的 Watch"] --> N2["API Server 逐个将存量对象包装为 ADDED 事件<br/>按流式分块（Chunked）平滑推送"]
        N2 --> N3["存量全部吐完后发送带注解的 BOOKMARK<br/>k8s.io/initial-events-end: true"]
        N3 --> N4["同一条连接无缝转入实时增量 Watch<br/>零大缓冲内存峰值、无 List-Watch 衔接缝隙"]
    end

    classDef risk fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef safe fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class O1,O2,O3 risk
    class N1,N2,N3,N4 safe
```

图 5 传统整包 List 内存峰值与现代 WatchList 流式初始化机制对比

如上图所示，当支持 `WatchList` 的现代客户端（如新版 `client-go` Reflector）初始化本地缓存时，它不再单独发起一次庞大的 HTTP `LIST` 请求，而是直接打开一条带有 `watch=true`、`allowWatchBookmarks=true` 和 `sendInitialEvents=true` 参数的 Watch 长连接：

```bash
$ kubectl get --raw "/api/v1/pods?watch=true&allowWatchBookmarks=true&sendInitialEvents=true&resourceVersionMatch=NotOlderThan"
{"type":"ADDED","object":{"kind":"Pod","apiVersion":"v1","metadata":{"name":"coredns-7d8f9","resourceVersion":"21004",...}}}
{"type":"ADDED","object":{"kind":"Pod","apiVersion":"v1","metadata":{"name":"nginx-web-6b4f8","resourceVersion":"21011",...}}}
{"type":"BOOKMARK","object":{"kind":"Pod","apiVersion":"v1","metadata":{"resourceVersion":"21045","annotations":{"k8s.io/initial-events-end":"true"}}}}
```

仔细看上面流式输出里的最后一行事件：API Server 先在一致快照下沿着 `cacher` 把所有存量对象逐条拆成普通的 `ADDED` 事件源源不断流式发给客户端——发完一个对象就能立刻回收这几 KB 的临时缓冲区，绝不在内存里憋出上百 MB 的巨型列表包；等到所有存量对象全部发完，API Server 紧接着下发一条带着特殊注解 `"k8s.io/initial-events-end": "true"` 的 `BOOKMARK` 事件。

客户端收到这枚标记书签后，就知道初始快照已经同步完毕，随即可直接把手里这批对象置为全量就绪基线，并在同一条已经建立好的 HTTP/2 流上无缝切入后续的增量变更监听——既消除了双端 OOM 尖峰，又把原本「先 List 再 Watch」两段分离请求之间的重连风险压到了零。

下面这张横向对比表，把今天我们剖析过的四种核心数据读取模式放在同一张尺度下对齐，方便你在调优集群或编写高性能控制器时快速做决策。

| 读取模式 | 核心参数特征 | 是否穿透 etcd 载荷 | 强一致性保障 | 内存峰值与主要代价 |
| :--- | :--- | :--- | :--- | :--- |
| 缓存弱一致 List | `resourceVersion="0"` | 否，直读 `watchCache.store` | 否（允许毫秒到秒级轻微滞后） | 整包组装仍有较大序列化峰值，但对 etcd 零负载 |
| 传统强一致 List | `resourceVersion=""`（旧版） | 是，直连 etcd 执行 Quorum Read | 是 | 对 etcd 造成严重磁盘扫描、网络序列化与 IOPS 冲击 |
| `ConsistentListFromCache` | `resourceVersion=""`（v1.31+ 默认开启） | 仅发送几十字节 `ReadIndex` 查水位 | 是（经由水位追平验证） | 彻底解放 etcd 载荷读取，兼顾线性一致与高吞吐 |
| `WatchList` 流式初始化 | `watch=true&sendInitialEvents=true` | 结合 `ConsistentListFromCache` 可全程不拉 etcd 载荷 | 是（配合 `initial-events-end` 书签切换） | 流式逐条发送消除 2x–3x 整包 OOM 尖峰，大幅缩短冷启动衔接窗口 |

看到这里，其实整套控制面数据链路的优化主线就已经完全浮出水面了。**在写路径上用无锁 CAS 与分片压低碰撞代价，在读路径上用内存缓存与流式初始化守住 etcd 账本。** 每一步架构演进都在死死守卫同一条工程底线，那就是绝不让上层控制循环的横向扩张压垮底层那台唯一的 Raft 状态机。

## 总结

在今天这篇文章中，我为你详细讲解了 Kubernetes 控制面如何站在客户端与 etcd 之间，把一份底层的键值存储塑造成撑起大规模集群的状态中枢。

我们首先与 [[中间件/ETCD/00 专栏导览|ETCD 专栏]] 划清了分层界线，解释了为什么只有 `kube-apiserver` 作为唯一客户端才能守住入口安全、屏蔽版本转换并用单入口漏斗隔离读放大，并澄清了 `Node Lease` 虽是普通 API 对象而非 etcd 原生租约，却通过剥离大 `Node` 对象大幅压低了写入载荷；随后钻进 `/registry/<group>/<resource>/<namespace>/<name>` 键空间、`k8s\x00` 二进制 Protobuf 格式与 `EncryptionConfiguration` 静态加密封装，看清了层次键前缀如何完美匹配 B+ 树范围扫描；接着深入推演了为什么 Kubernetes 坚决放弃分布式悲观锁，而是把 etcd 全局 `ModRevision` 直接映射成 `metadata.resourceVersion`，借助原子的 `Txn` CAS 事务与 `409 Conflict` 退避重试构建无锁并发控制，并通过 `/status` 子资源、`EndpointSlice` 分片与 SSA 压低冲突率；然后揭开了 API Server 内部 `cacher` 组件的 `store` 索引、环形缓冲窗口和 Slow Watcher 保护机制，算清了单条 etcd Watch 流扇出上千客户端的容量账；最后顺着历史版本压缩导致的 `410 Gone` 与重拉风暴，串联起了 `BOOKMARK` 书签推进、`ConsistentListFromCache` 基于 `ReadIndex` 和 `ProgressNotify` 的强一致内存服务，以及彻底消灭大列表内存尖峰的流式 `WatchList` 演进全貌。

至此，服务端侧的「接请求 → 过三关 → 落账本 → 入缓存」已经全部贯通。在下一篇文章 [[云原生/Kubernetes核心原理与架构/08 List-Watch 与 Informer 架构——Reflector、DeltaFIFO、Indexer 与控制器工作队列|List-Watch 与 Informer 架构]] 中，我们将把视线跨过网络，钻进每一个控制器和 `kubelet` 进程内部，看看客户端侧的 `Reflector`、`DeltaFIFO`、`Indexer` 和工作队列是如何跟服务端的 `Watch Cache` 默契配合，共同运转起 Kubernetes 的整套分布式神经系统的。

## 参考资料

1. Kubernetes Documentation, *Kubernetes API Concepts — Resource Versions*: https://kubernetes.io/docs/reference/using-api/api-concepts/
2. Kubernetes Community, *API Conventions — Resource Version Semantics*: https://github.com/kubernetes/community/blob/master/contributors/devel/sig-architecture/api-conventions.md
3. Kubernetes Source Code, `staging/src/k8s.io/apiserver/pkg/storage/cacher`: https://github.com/kubernetes/kubernetes/tree/master/staging/src/k8s.io/apiserver/pkg/storage/cacher
4. Kubernetes Enhancement Proposal KEP-956, *Watch Bookmarks*: https://github.com/kubernetes/enhancements/tree/master/keps/sig-api-machinery/956-watch-bookmark
5. Kubernetes Enhancement Proposal KEP-2340, *Consistent Reads from Cache*: https://github.com/kubernetes/enhancements/tree/master/keps/sig-api-machinery/2340-Consistent-reads-from-cache
6. Kubernetes Enhancement Proposal KEP-3157, *Streaming List Responses*: https://github.com/kubernetes/enhancements/tree/master/keps/sig-api-machinery/3157-streaming-list-responses
7. etcd Documentation, *API Guarantees & Transactions*: https://etcd.io/docs/v3.5/learning/api_guarantees/
