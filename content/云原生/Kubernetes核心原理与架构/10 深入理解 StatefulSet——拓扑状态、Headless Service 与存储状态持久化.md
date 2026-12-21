---
title: "10 深入理解 StatefulSet——拓扑状态、Headless Service 与存储状态持久化"
date: 2026-12-16
tags: [Kubernetes, 云原生, 控制器模式, 分布式系统, 存储引擎]
keywords: [StatefulSet, Headless Service, volumeClaimTemplates, OrderedReady, Parallel, partition, persistentVolumeClaimRetentionPolicy, ControllerRevision, PodDisruptionBudget]
aliases: [深入理解StatefulSet, StatefulSet拓扑状态与存储状态持久化]
---

# 10 深入理解 StatefulSet——拓扑状态、Headless Service 与存储状态持久化

**摘要：**

在掌握了控制器模式与 Deployment 对无状态副本集的编排原理之后，真正将数据库、消息队列和分布式协调系统搬上 Kubernetes 时，工程师最先撞上的难题就是所有副本不再可以随意互换。本文沿着「无状态假设失效 → 拓扑与存储状态拆解 → Headless Service 网络身份 → volumeClaimTemplates 存储绑定 → 控制器内部状态机与分段灰度 → 能力边界」这条因果链，为你彻底讲透 StatefulSet 的设计本质。文章先剖析为什么 Deployment 的随机命名、并发启停和共享卷模型会在 MySQL 主从、etcd 和 ZooKeeper 集群中触发数据损坏、启动竞争与身份失忆；接着揭示 StatefulSet 如何通过唯一不可变的序号，将「有状态」拆解为拓扑状态与存储状态两条正交轨道，并分别用 `Headless Service` 的 Pod 级 DNS A 记录与 `volumeClaimTemplates` 的确定性 PVC 命名予以落地；随后深入 `pkg/controller/statefulset` 协调伪代码，结合三节点集群推演 `OrderedReady` 与 `Parallel` 在创建、缩容与更新上的不对称语义、缩容刻意保留孤儿 PVC 的数据安全考量、`persistentVolumeClaimRetentionPolicy` 自动清理策略，以及 `ControllerRevision` 与 `partition` 分段灰度更新的完整流程，最终对照网络存储与本地盘故障恢复路径以及 `PodDisruptionBudget` 约束，划清 StatefulSet 与上层 Operator 之间的职责边界。

## 从 Deployment 的边界说起：为什么有状态应用需要独立身份

今天我和你分享的主题是：深入理解 StatefulSet，以及 Kubernetes 究竟是如何把「有状态」这件让无数编排系统头疼的事情，拆解成拓扑状态与存储状态来逐一落地的。

在上一篇 [[云原生/Kubernetes核心原理与架构/09 编排其实很简单——控制器模型、PodTemplate 与 Deployment 滚动更新机制|编排其实很简单]] 中，我为你详细讲解了 Kubernetes 控制器的调谐循环模型，以及 Deployment 如何通过操控 ReplicaSet 的副本数量来实现应用的水平扩缩容与零中断滚动更新。

不过，Deployment 和 ReplicaSet 之所以能够如此干脆地批量增删和替换 Pod，其实完全依赖于一个在背后默默成立的前提假设：**在这个工作负载里，所有的 Pod 都是完全等价、可以彼此替换的无状态副本**。

在经典的云计算隐喻里，Deployment 管理的这些无状态 Pod 就像「家畜（Cattle）」：每一只都没有独一无二的名字，只领一个类似 `web-5c2b9f7d4-a9mx` 的随机编号。

当某一个副本发生 OOM 或者所在节点宕机时，控制器不会去抢救那只具体的 Pod，而是随手在不同节点上拉起一只全新的副本顶上去，再通过 Service 把外部流量均衡地分摊过去。

对于无状态 Web 服务、API 网关或者纯粹的计算微服务来说，这套假设不仅够用，而且正是高可用与弹性伸缩的基石。

可是一旦我们把目光转向 MySQL 主从集群、etcd、ZooKeeper 或者 Kafka 这样的分布式有状态应用，Deployment 的这套无状态公理就会在第一时间彻底崩塌。

你可以想象一个最经典的三节点 MySQL 主从复制集群，假如我们硬要用一个 `replicas: 3` 的 Deployment 来部署它，接下来立刻会在四个地方同时出事：

第一处出事的是实例之间的网络寻址。在主从集群里，第 0 号实例通常是承担写入的主库，另外两个从库在启动初始化时必须明确知道主库的网络地址才能连上去拉取 Binlog。

可在 Deployment 的模型里，一旦主库 Pod 发生重启重建，它的名字和 IP 地址全都会换掉，所有从库手里握着的连接地址瞬间失效。

第二处出事的是启动先后依赖。从库容器启动后往往需要立即向主库发起全量或增量同步，而 Deployment 会把三个副本并发拉起，谁也不会等谁就绪，结果从库在主库尚未初始化完毕时反复连接失败并陷入重启循环。

第三处出事的是持久化数据的绑定关系。假如你给这个 Deployment 的 Pod 模板挂载了一块声明为 `ReadWriteOnce` 的云盘 PVC，调度器要么因为这块盘只能挂载在单台宿主机上而被迫把三个 MySQL 进程全挤在同一台机器里，让三个进程同时读写同一个 `/var/lib/mysql` 目录直接把 InnoDB 数据页写坏；要么你干脆用本地临时卷，结果 Pod 只要被驱逐重建一次，历史数据就当场清空。

第四处出事的是滚动更新与缩容时的角色破坏。Deployment 在更新时默认会开启 `maxSurge` 先建新副本再删旧副本，如果此时集群里同时存在两个都自称可以接收写入的主库，双主写入在异步复制下必然造成数据分歧；而在缩容时 Deployment 随机挑选被删对象，完全可能一刀砍掉正在写数据的主库而留下只读的从库。

正是为了解决这一类问题，Kubernetes 团队在早期的 v1.3 版本中率先引入了一个叫作 PetSet（宠物集）的实验性对象，取意就是把必须单独照料、有自己名字和专属领地的有状态实例比作「宠物（Pet）」，后来考虑到这个隐喻对部分工程师不够直观，才在 v1.5 版本正式更名为今天我们熟知的 StatefulSet。

把「家畜」与「宠物」这个比喻再往深处想一步，你还能立刻推导出有状态应用在运维成本上的本质差异：1000 只无状态 Pod 和 10 只无状态 Pod 的运维方式完全相同，都可以批量伸缩、批量替换；而有状态应用里的每一个实例都有自己的名字、履历和专属存储，管理 1000 个有状态成员的复杂度几乎是管理 10 个的 100 倍。

那么，StatefulSet 究竟用了什么高明的架构设计，既沿用了 Kubernetes 统一的控制器循环，又把有状态应用的这一连串难题收服得服服帖帖呢？

其实，如果你把 Kubernetes 源码树里的 `pkg/controller/statefulset` 翻开来看，就会发现 StatefulSet 的核心设计思想出奇地简洁：**它把应用「有状态」的诉求抽象成了拓扑状态与存储状态两大块**，并没有在控制器里硬塞任何数据库或分布式协议的业务逻辑。

所谓拓扑状态，解决的是「集群里一共有多少个实例、每一个实例叫什么名字、它们按什么顺序启动与退出，以及外部该如何稳定地找到某一个特定编号的实例」的问题。

而所谓存储状态，解决的则是「哪怕某一个实例在宿主机故障后被销毁并迁移到另一台机器上重建，它依然能够准确无误地找回并重新挂载自己原先使用的那块数据盘」的问题。

更有意思的是，StatefulSet 在底层只用了一个极简的锚点，就把这两大状态和所有的生命周期操作全部串成了一条确定性的因果链，这个锚点就是从 `0` 开始连续递增的不可变序号（Ordinal）。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    ORD["不可变序号 Ordinal<br/>（0, 1, 2 ... N-1）"] --> POD["Pod 名称固化<br/>mysql-0 / mysql-1 / mysql-2"]
    ORD --> DNS["拓扑状态：网络身份<br/>mysql-0.mysql-svc.default.svc.cluster.local"]
    ORD --> PVC["存储状态：独占持久化卷<br/>data-mysql-0 -> PV-001"]
    POD --> SEQ["默认串行生命周期<br/>创建正序 0→1→2，删除/更新逆序 2→1→0"]
    DNS --> APP["应用层拓扑锚点<br/>主从连接 / 成员发现 / 证书 SAN"]
    PVC --> DATA["数据与实例解耦<br/>跨节点重建仍绑回原卷"]

    classDef root fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef state fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef effect fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class ORD root
    class POD,DNS,PVC,SEQ state
    class APP,DATA effect
```

图 1 StatefulSet 以不可变序号为根串联拓扑状态与存储状态的整体结构

如上图所示，一旦每一个副本拥有了一个从 `0` 到 `replicas - 1` 固定不变的序号（在 Kubernetes v1.27 及更高版本中，你还可以通过 `spec.ordinals.start` 把起始序号从 `0` 调整为其他整数以适配遗留集群的编号习惯），它的 Pod 名称、Pod 级 DNS 域名、独占的 PVC 名称，乃至创建、更新和缩容时的执行顺序，就全都被锁死在这个序号之上。

**StatefulSet 并不是更高级的 Deployment，而是用不可变序号换取身份与存储的确定性。** 理解了这一条设计交换，后面所有看似繁琐的约束和性能代价就全都能推导出来。

## 拓扑状态与 Headless Service：如何把「名字」变成稳定的网络身份

搞清楚了 StatefulSet 的顶层拆解逻辑之后，接下来我们就顺着图 1 里的第一条分支，看一看它是如何把「拓扑状态」——尤其是稳定网络身份——在 Kubernetes 现有的网络模型里真实落地的。

在前面探讨服务的架构时我们已经知道一个非常重要的事实：在 Kubernetes 里，普通 Service 的核心工作原理是为后端一组完全等价的 Pod 分配一个虚拟 IP（ClusterIP），当客户端访问这个 Service 的域名或 VIP 时，由节点上的 `kube-proxy` 通过 iptables、IPVS 或 eBPF 规则，把请求随机负载均衡到后端任意一个健康 Pod 的 IP 上。

这种「盲盒式」的负载均衡，对于无状态 Web 服务来说求之不得，可如果换到刚才的三节点数据库集群里，问题就来了：当 `mysql-1` 这只从库容器启动并准备向主库发起数据同步时，它需要的不是「随便连到三个 MySQL 实例里的某一个」，而是「精确地、每一次都只连到编号为 `0` 的那个主库」。

同样地，对于 ZooKeeper 或 etcd 这样的共识协调系统，每一个节点在启动配置里都必须明确写出整个集群各个对等节点的成员地址（例如 `server.1=...`、`server.2=...`、`server.3=...`），任意两台机器之间都要点对点建立连接。

那么，Kubernetes 要怎样才能在不给 Pod 强行分配静态 IP 的前提下，让集群里的任何客户端都能精准定位到某一个特定序号的 Pod 呢？

答案就藏在 Headless Service（无头服务）之中。

所谓 Headless Service，其实就是我们在定义 Service API 对象时，刻意把 `spec.clusterIP` 字段显式设置成 `"None"` 的一种特殊 Service。

这等于是在告诉 API Server 和 `kube-proxy`：请不要为这个 Service 分配任何虚拟 ClusterIP，也不要在节点上生成任何负载均衡转发规则，你只需要老老实实地把符合 `selector` 条件的后端 Pod IP 收集进对应的 `EndpointSlice` 对象里就够了。

接下来，就是最关键的一步配合了。当我们在创建 `StatefulSet` 对象时，API Schema 会强制要求你在 `spec.serviceName` 字段里填写一个已经存在的 Headless Service 名称，下面是一份典型的最小可执行 YAML 定义：

```yaml
apiVersion: v1
kind: Service
metadata:
  name: mysql-headless
spec:
  clusterIP: None
  selector:
    app: mysql
  ports:
    - port: 3306
      name: mysql
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: mysql
spec:
  serviceName: mysql-headless
  replicas: 3
  selector:
    matchLabels:
      app: mysql
  template:
    metadata:
      labels:
        app: mysql
    spec:
      containers:
        - name: mysql
          image: mysql:8.0
          ports:
            - containerPort: 3306
              name: mysql
          env:
            - name: MYSQL_ROOT_PASSWORD
              value: "example-pass"
```

把上面这份清单通过 `kubectl apply` 提交给集群之后，StatefulSet 控制器在创建出 `mysql-0`、`mysql-1`、`mysql-2` 这三只 Pod 的同时，还会悄悄替每一只 Pod 填上两个普通 Deployment Pod 从来不会自动写入的底层字段。

第一个字段是 `spec.hostname`，控制器会把它写死成 Pod 自己的名字（例如 `mysql-0`）；第二个字段是 `spec.subdomain`，控制器会把它写死成 `spec.serviceName` 指定的名字（即 `mysql-headless`）。

不仅如此，从 Kubernetes v1.28 开始正式稳定的机制中，控制器还会顺手为每只 Pod 贴上一枚 `controller.kubernetes.io/pod-index` 标签（比如 `mysql-0` 的标签值为 `"0"`）。

在 v1.28 之前，容器内部如果想知道自己是第几号成员（比如 Kafka 需要设置 `broker.id`、ZooKeeper 需要写入 `/data/myid`），只能通过 `Init Container` 用正则去截取 `HOSTNAME` 环境变量末尾的数字；而有了这枚官方标签后，我们直接通过 Downward API 的 `fieldRef` 就能把序号干净地注入成容器环境变量：

```yaml
env:
  - name: POD_INDEX
    valueFrom:
      fieldRef:
        fieldPath: metadata.labels['controller.kubernetes.io/pod-index']
```

这段配置在 Kubernetes v1.28 及以上版本里无需任何脚本解析即可直接生效，而且它的值完全由 StatefulSet 控制器严格维护，不会因为 Pod 名称前缀恰好带有数字而发生解析歧义。

回到网络层，站在集群 DNS 组件 CoreDNS 的视角来看，一旦它通过 List-Watch 机制在 `EndpointSlice` 里看到了属于 Headless Service `mysql-headless` 的后端 Pod，并且这些 Pod 的 `hostname` 和 `subdomain` 恰好匹配时，CoreDNS 就会立即为这个 Headless Service 生成两层截然不同的 DNS 记录。

我们可以直接启动一个临时的调试容器，用 `nslookup` 命令把这两层 DNS 解析结果拉出来验证一遍：

```bash
$ kubectl run dns-probe --rm -it --image=busybox:1.36 --restart=Never -- sh
/ # nslookup mysql-headless.default.svc.cluster.local
Server:    10.96.0.10
Address:   10.96.0.10:53

Name:      mysql-headless.default.svc.cluster.local
Address:   10.244.1.15
Name:      mysql-headless.default.svc.cluster.local
Address:   10.244.2.21
Name:      mysql-headless.default.svc.cluster.local
Address:   10.244.3.9

/ # nslookup mysql-0.mysql-headless.default.svc.cluster.local
Server:    10.96.0.10
Address:   10.96.0.10:53

Name:      mysql-0.mysql-headless.default.svc.cluster.local
Address:   10.244.1.15
```

把目光停在上面两条 `nslookup` 的返回结果上，你可以非常清晰地看到两层解析记录的差异：第一条直接查询服务名 `mysql-headless.default.svc.cluster.local` 时，DNS 服务器返回的是后端所有就绪 Pod 的真实 IP 列表（而在普通 Service 下，这里只会返回一个固定的 ClusterIP）；第二条查询 `<pod-name>.<svc-name>.<namespace>.svc.cluster.local` 这个完整格式时，CoreDNS 精准地只返回了 `mysql-0` 这一只 Pod 当前的真实 IP `10.244.1.15`。

接下来，我们做一个破坏性实验：手工执行 `kubectl delete pod mysql-0`，强行模拟这只 Pod 所在的宿主机发生内核崩溃或者被调度器迁移重建的过程。

几秒钟后，StatefulSet 控制器在协调循环里发现编号 `0` 的位置空了出来，于是立刻重新创建出一只名字依然叫 `mysql-0` 的新 Pod。

假如此刻它被调度器放到了另一台宿主机 `worker-node-4` 上，被 CNI 插件重新分配了一个完全不同的新 IP `10.244.4.38`，此时我们在调试容器里再查一次同一条域名：

```bash
$ kubectl get pod mysql-0 -o wide
NAME      READY   STATUS    RESTARTS   AGE   IP            NODE
mysql-0   1/1     Running   0          18s   10.244.4.38   worker-node-4

$ kubectl exec dns-probe -- nslookup mysql-0.mysql-headless.default.svc.cluster.local
Server:    10.96.0.10
Address:   10.96.0.10:53

Name:      mysql-0.mysql-headless.default.svc.cluster.local
Address:   10.244.4.38
```

你可以看到，虽然 `mysql-0` 的宿主机从老节点换到了 `worker-node-4`，Pod IP 也从 `10.244.1.15` 彻底变成了 `10.244.4.38`，但 `mysql-0.mysql-headless.default.svc.cluster.local` 这个网络身份却自始至终稳如磐石，并且自动刷新到了最新的 Pod IP 上。

在同命名空间下，应用甚至可以直接把短域名 `mysql-0.mysql-headless` 写进数据库主从复制配置、双向 TLS 证书的 SAN（Subject Alternative Name）扩展字段或者分布式协调系统的成员列表里，哪怕 Pod 重建一百次，配置文件和证书都无需改动一行。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph NORMAL["普通 Service（clusterIP: 10.96.x.x）"]
        C1["客户端请求 my-svc"] --> DNS1["CoreDNS 返回固定 ClusterIP"]
        DNS1 --> KP["kube-proxy 规则负载均衡"]
        KP -->|"随机转发"| P1["任意就绪 Pod"]
    end

    subgraph HEADLESS["Headless Service（clusterIP: None）"]
        C2["客户端请求 mysql-0.mysql-headless"] --> DNS2["CoreDNS 监听 EndpointSlice"]
        P0["Pod mysql-0（IP 动态变化）"] -.->|"Ready=True 或开启 publishNotReadyAddresses"| EPS["EndpointSlice 维护当前 IP"]
        EPS -->|"同步记录"| DNS2
        DNS2 -->|"返回 Pod-0 独占 A 记录"| C2
        C2 -->|"直连当前 Pod IP"| P0
    end

    classDef norm fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef head fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef core fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class C1,DNS1,KP,P1 norm
    class C2,DNS2,EPS head
    class P0 core
```

图 2 普通 Service 与 Headless Service 在 Pod 级 DNS 解析机制上的核心差异

从上图中不难看出，StatefulSet 的稳定网络身份本质上是一种「名字不变、地址动态映射」的解耦设计，而在这个看似顺滑的机制背后，有四条在生产排障中极易踩坑的硬边界必须交代清楚。

第一条边界，是「稳定身份」绝对不等于「稳定 IP」。Pod 重建后只要换了节点，Pod IP 几乎必然发生变化，CoreDNS 依靠监听 `EndpointSlice` 来更新 A 记录，从新 Pod 就绪到新记录被解析之间通常存在 1 到 5 秒左右的同步延迟与本地 DNS TTL 缓存窗口。

如果你的数据库从库或客户端在启动时只解析一次域名，并把解析出来的 IP 死死缓存在长连接池对象里永不刷新，那么 `mysql-0` 重建之后，客户端依然会卡在向旧 IP 发起 TCP 重连的死循环里；因此，消费 Pod 级 DNS 的客户端必须配置连接最大生命周期，或者在连接失败重试时强制重新解析 DNS。

第二条边界，是 `publishNotReadyAddresses` 开关解决的启动自举僵局。默认情况下，Headless Service 只会把状态已经 `Ready` 的 Pod 放进 `EndpointSlice` 的就绪端点并生成 DNS 记录。

可像 etcd、ZooKeeper 或 Cassandra 这类依靠成员协议自组织的集群，每一个成员在还没有启动完成（也就是处于 NotReady 状态）之前，就需要先通过 DNS 解析到同伴的地址完成握手选主，此时如果 DNS 对未就绪的 Pod 全都返回 `NXDOMAIN`，整个集群就会陷入「我不就绪就拿不到域名，拿不到域名我就永远无法就绪」的互锁僵局。

在 Headless Service 里显式设置 `publishNotReadyAddresses: true` 就能打破这个死锁，让 Pod 只要拿到了 IP 就立刻拥有 DNS 记录；但需要注意的是，这个配置最好只用在集群内部成员互访的专用 Headless Service 上，避免把外部读流量导进尚未完成数据预热的实例，而另外再建一个不开启该选项的普通 Service 专门承接外部访问。

第三条边界，是 `spec.serviceName` 与 `ClusterIP` 校验的隐性错配。StatefulSet 允许你把 `spec.serviceName` 写成一个实际存在但带了 `ClusterIP` 的普通 Service 名字，甚至写成标签选择器 `selector` 与 StatefulSet 模板不匹配的 Service 名字，API Server 在创建时并不会立刻报错拦下你，Pod 也能正常跑起来，唯独所有的 `<pod-name>.<svc-name>` 域名全部解析失败。

如果真的发生这类配置失误，由于 `spec.serviceName` 和 `spec.selector` 在 StatefulSet 创建之后都是不可变字段（修改会被 API Server 直接拒绝），唯一的修正办法就是重建 StatefulSet。

第四条边界，是安全与身份复用带来的衍生责任。由于 `mysql-0.mysql-headless` 可以长期写进双向 TLS 证书的 SAN 字段，当某个序号的 Pod 被重建时，新实例天然继承了这个身份；如果某个序号的实例曾因配置泄露或入侵需要彻底重置凭据，单靠删除 Pod 是不够的，还必须同步完成证书吊销与轮换。

对于需要多节点组网的分布式系统来说，Pod 级 DNS 还有一个常被低估的用法，就是在 `initContainers` 里自动拼装对等节点清单。以三节点 etcd 或 ZooKeeper 为例，容器在启动前只需要读出自己的序号和预设的副本数 `3`，就能在脚本里直接拼出 `infra-0=http://infra-0.infra-headless:2380,infra-1=http://infra-1.infra-headless:2380,infra-2=http://infra-2.infra-headless:2380` 这样的集群引导参数——这种「还未调度就知道所有同伴是谁」的确定性，正是无状态模型永远无法提供的能力。

## 存储状态持久化：volumeClaimTemplates、孤儿 PVC 与保留策略

弄明白了「名字和网络位置」是如何固定的之后，接下来我们就需要顺着图 1 的第二条分支，去解决有状态应用最核心的数据诉求：**当携带状态的 Pod 被销毁并重建时，如何保证它挂回的依然是原先那块存储卷。**

在后面的 [[云原生/Kubernetes核心原理与架构/13 PV、PVC 与 StorageClass——存储解耦设计、两阶段处理与延迟拓扑绑定|PV、PVC 与 StorageClass]] 专栏中，我会专门用整篇文章为你剖析 Kubernetes 存储抽象的解耦体系；在这里，你只需要记住一个最直观的映射关系：PV（PersistentVolume）就像集群里的真实磁盘，而 PVC（PersistentVolumeClaim）则是应用向平台递交的一张「磁盘申请单」与绑定凭据，一旦某张 PVC 和某块 PV 绑定成功，它们的对应关系就会在持久层被锁死。

假如你用 Deployment 管理一个三副本应用，并在 Pod 模板里写死引用一个名叫 `mysql-data` 的 PVC，那么三个副本在调度时都会去争抢这同一张申请单、挂载同一块盘，最终不仅 `ReadWriteOnce` 卷无法跨节点挂载，哪怕挤在同一节点也会把底层文件写得稀烂。

为了彻底让每一号实例都独占一份互不干扰的持久化存储，StatefulSet 在 API 对象结构里与 `spec.template`（Pod 模板）并列，专门引入了一个叫作 `spec.volumeClaimTemplates` 的字段——正如我在上一篇探讨控制器模型时预告过的那样，它本质上就是「PVC 的模板」。

我们直接把一段带有 `volumeClaimTemplates` 的完整 StatefulSet 定义写出来，看清 Pod 容器是怎么跟每一份专属 PVC 对应起来的：

```yaml
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: mysql
spec:
  serviceName: mysql-headless
  replicas: 3
  selector:
    matchLabels:
      app: mysql
  template:
    metadata:
      labels:
        app: mysql
    spec:
      containers:
        - name: mysql
          image: mysql:8.0
          volumeMounts:
            - name: data
              mountPath: /var/lib/mysql
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes: ["ReadWriteOnce"]
        storageClassName: fast-ssd
        resources:
          requests:
            storage: 50Gi
```

把目光聚焦在最后这十几行 `volumeClaimTemplates` 上：在这里，我们定义了一个模板名叫 `data` 的申请单，声明要向名为 `fast-ssd` 的 StorageClass 申请 `50Gi` 的 `ReadWriteOnce`（单节点读写）块存储；而在上面的业务容器 `volumeMounts` 里，我们直接声明挂载一个名为 `data` 的卷，完全不需要在 `spec.template.spec.volumes` 里手写任何具体的 PVC 名称。

当 StatefulSet 控制器开始创建编号为 `0`、`1`、`2` 的 Pod 时，它在真正把 Pod 对象发给 API Server 之前，会在控制循环内部（对应源码 `pkg/controller/statefulset/stateful_pod_control.go` 中的 `createPersistentVolumeClaims` 方法）根据这条固定的拼装公式计算出该序号专属的 PVC 名称：`<volumeClaimTemplate-name>-<statefulset-name>-<ordinal>`。

具体到上面这个例子里，控制器在创建 `mysql-0` 之前，会先在集群里检查有没有一个名叫 `data-mysql-0` 的 PVC：如果没有，就先照着 `volumeClaimTemplates` 里的模板把 `data-mysql-0` 这张 PVC 创建出来，触发 `fast-ssd` StorageClass 动态供给出一块 50 GiB 的真实云盘 `pvc-aaa` 并绑定上去，然后才把 `mysql-0` Pod 模板里的卷引用改写成绑定到 `data-mysql-0`。

随后轮到 `mysql-1` 和 `mysql-2` 时，再分别按同样规则生成并挂载 `data-mysql-1` 和 `data-mysql-2`；如果需要同时为同一个应用挂载多块用途不同的盘（例如 ZooKeeper 需要把事务日志 `datalog` 和内存快照 `data` 放在两块独立磁盘上以保证顺序写 I/O 性能），你只需要在 `volumeClaimTemplates` 数组里多写几个模板项即可。

现在，让我们在终端里执行几条命令，亲手验证一下这套绑定关系在 Pod 销毁重建与缩容时的真实表现：

```bash
$ kubectl get pvc
NAME           STATUS   VOLUME                                     CAPACITY   ACCESS MODES   STORAGECLASS
data-mysql-0   Bound    pvc-8a12e4f0-1111-4b2c-9a00-000000000001   50Gi       RWO            fast-ssd
data-mysql-1   Bound    pvc-8a12e4f0-2222-4b2c-9a00-000000000002   50Gi       RWO            fast-ssd
data-mysql-2   Bound    pvc-8a12e4f0-3333-4b2c-9a00-000000000003   50Gi       RWO            fast-ssd

$ kubectl exec mysql-0 -- sh -c "echo 'primary-record-01' > /var/lib/mysql/test.txt"
$ kubectl delete pod mysql-0
pod "mysql-0" deleted

$ kubectl exec mysql-0 -- cat /var/lib/mysql/test.txt
primary-record-01
```

可以看到，哪怕我们把 `mysql-0` 这只 Pod 彻底删掉，让 StatefulSet 控制器在另一台宿主机上重新建起一只全新的 `mysql-0` 容器，新 Pod 创建时控制器依然会用同一套命名公式算出它应该找 `data-mysql-0`。

而 `data-mysql-0` 这张 PVC 自始至终压根没被删除过，依然牢牢绑着那块存有数据的 `pvc-8a12e4f0-1111...`，于是新拉起的 `mysql-0` 刚一挂载 `/var/lib/mysql`，昨天写进去的 `test.txt` 立刻原封不动地出现在了眼前。

说到这里，紧接着就会引出 StatefulSet 在存储管理上最容易让初学者觉得反直觉、却又体现极深工程考量的一条经典规则：**在默认配置下，缩容或删除 StatefulSet 时，控制器都不会自动删除这些 PVC。** 哪怕你的 `replicas` 从 3 减到 1，或者整套工作负载都被删掉，这些由控制器亲手建出的 PVC 依然会完好无损地留在命名空间里。

如果你执行一条 `kubectl scale statefulset mysql --replicas=1`，随后再用 `kubectl get pods` 和 `kubectl get pvc` 对照查看，就会看到下面这样一幅画面：

```bash
$ kubectl scale statefulset mysql --replicas=1
statefulset.apps/mysql scaled

$ kubectl get pods
NAME      READY   STATUS    RESTARTS   AGE
mysql-0   1/1     Running   0          12m

$ kubectl get pvc
NAME           STATUS   VOLUME                                     CAPACITY   ACCESS MODES   STORAGECLASS
data-mysql-0   Bound    pvc-8a12e4f0-1111-4b2c-9a00-000000000001   50Gi       RWO            fast-ssd
data-mysql-1   Bound    pvc-8a12e4f0-2222-4b2c-9a00-000000000002   50Gi       RWO            fast-ssd
data-mysql-2   Bound    pvc-8a12e4f0-3333-4b2c-9a00-000000000003   50Gi       RWO            fast-ssd
```

尽管 `mysql-1` 和 `mysql-2` 两只 Pod 已经被控制器老老实实地销毁掉了，但 `data-mysql-1` 和 `data-mysql-2` 这两张 PVC 却像两座无主的孤岛一样依然 `Bound` 在那里。

为什么要刻意把这些「孤儿 PVC」留下来，而不干脆在缩容时顺手删干净呢？

原因其实非常沉重也很现实：对于绝大多数动态配置的云盘 StorageClass 来说，底层 PV 默认的回收策略（`reclaimPolicy`）都是 `Delete`。

这意味着在 Kubernetes 里，删除一张 PVC 对象往往会直接触发云厂商或存储插件的异步删除接口，把磁盘上的几十 GB 乃至几 TB 数据连同块设备一起彻底物理抹除；万一值班同学在凌晨犯迷糊把 `replicas` 手抖改成了 `0` 再改回 `3`，或者误删了一套生产环境的 StatefulSet，一旦控制器连 PVC 也一并自动级联清空，那整个核心数据库的数据就会在几秒钟内灰飞烟灭。

在「默认留下一批无人认领、但未来扩容回来还能立刻接续数据的磁盘（最多多花一点存储费用）」与「一次手误或异常缩容就直接不可逆地销毁生产数据」之间，早期 Kubernetes 架构师毫不犹豫地选择了把数据安全放在第一位，刻意不让 `volumeClaimTemplates` 创建出的 PVC 挂载指向 StatefulSet 的 `ownerReference`。

不过，孤儿 PVC 留下来之后，如果运维流程跟不上，还容易埋下一颗非常隐蔽的「同名不同命」定时炸弹。举个例子，某天某位同事确认缩容后不再需要 `data-mysql-2` 就手动把它删了，两周后业务峰值到来集群重新扩容回 3 副本，控制器照样会建出一张名字一模一样的全新 `data-mysql-2`——可里面装的是一块完全空白的磁盘，如果监控或备份脚本只认 PVC 名字而不核对卷 UID，就会误以为数据一切正常，直到新成员以空盘状态加入集群引发全量快照同步风暴才暴露出来。

而且对于那些跑在 CI/CD 流水线里的临时压测集群，或者分片数据完全可以从上游重算、缩容后只希望立刻释放云盘账单的缓存集群来说，长年累月积攒下来的孤儿 PVC 确实成了一笔巨大的运维负担。

为此，Kubernetes 社区在 KEP-1847 中引入了 `StatefulSetAutoDeletePVC` 机制（Kubernetes v1.23 Alpha，v1.27 进入 Beta 并默认启用，最终在 v1.32 正式转为 GA），为 StatefulSet 的 `spec` 新增了一个专门管清理策略的开关：`persistentVolumeClaimRetentionPolicy`。

```yaml
spec:
  persistentVolumeClaimRetentionPolicy:
    whenDeleted: Delete
    whenScaled: Retain
```

这段只有四行的策略把「什么时候自动删盘」精确拆成了两个正交的生命周期维度：

- `whenDeleted` 决定当整套 StatefulSet 对象被 `kubectl delete` 删除时，该如何处置它名下的所有 PVC；
- `whenScaled` 决定当 StatefulSet 因为 `replicas` 调小而发生缩容时，该如何处置多出来的高序号 PVC（需要注意的是，滚动更新和单 Pod 重建绝对不会触发这里的删盘逻辑，否则每次升级都会丢光数据）。

两项配置的默认值依然保持最保守的 `Retain / Retain`，而当你在其中任一维度显式写上 `Delete` 时，StatefulSet 控制器在内部就会悄悄借助 [[云原生/Operator与控制面扩展/03 Finalizer 与 OwnerReference——垃圾回收器原理、级联删除与 Terminating 卡死排查|OwnerReference 级联删除]] 机制，动态地给对应 PVC 的 `metadata.ownerReferences` 加上指向当前 StatefulSet（如果是 `whenDeleted: Delete`）或指向待删除 Pod（如果是 `whenScaled: Delete`）的从属声明，交给集群垃圾回收器按顺序回收；反之如果再把策略改回 `Retain`，控制器又会把这些 `ownerReferences` 摘掉。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    STS["StatefulSet 触发变更事件"] --> TYPE{"变更类型判断"}
    TYPE -->|"单 Pod 重建或滚动更新"| KEEP["保留同名 PVC<br/>新 Pod 重新挂载原 PV"]
    TYPE -->|"缩容：replicas 减小"| WS{"whenScaled 策略"}
    TYPE -->|"删除 StatefulSet 对象"| WD{"whenDeleted 策略"}

    WS -->|"Retain（默认）"| ORPHAN["Pod 删除，保留孤儿 PVC<br/>未来回扩可恢复历史数据"]
    WS -->|"Delete"| OWNPOD["给 PVC 挂上 Pod OwnerRef<br/>随 Pod 删除级联抹除底层盘"]

    WD -->|"Retain（默认）"| ORPHAN2["保留全部 PVC<br/>需人工核对后清理"]
    WD -->|"Delete"| OWNSTS["给 PVC 挂上 StatefulSet OwnerRef<br/>整套下线时自动释放存储"]

    classDef entry fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef safe fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef danger fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class STS,TYPE,WS,WD entry
    class KEEP,ORPHAN,ORPHAN2 safe
    class OWNPOD,OWNSTS danger
```

图 3 StatefulSet 在不同变更事件下对 PVC 的保留与级联清理路径

在真实生产环境里，最稳妥且常用的折中组合往往是 `whenDeleted: Delete` 搭配 `whenScaled: Retain`（临时实验环境可以双 `Delete`，核心数据库则保持双 `Retain` 由专人审批清理）。

不过这里有三条存储侧的暗坑必须提前记住：

第一，如果你在尚未开启 `StatefulSetAutoDeletePVC` 的老旧集群里提交带有 `persistentVolumeClaimRetentionPolicy` 的 YAML，API Server 会直接把这个未知字段静默裁剪掉，`kubectl apply` 不会报错，`kubectl get -o yaml` 里也看不到它，缩容删盘行为压根不会发生。

第二，`spec.volumeClaimTemplates` 一旦创建之后和 `serviceName` 一样也是不可变字段（StatefulSet 仅放行 `replicas`、`template`、`updateStrategy`、`minReadySeconds`、`ordinals` 和 `persistentVolumeClaimRetentionPolicy` 的原地更新）。

这意味着假如你以后想把 `data` 卷从 `50Gi` 扩容到 `200Gi`，千万不要试图去改 StatefulSet 的 `volumeClaimTemplates`，因为 API Server 在准入阶段就会直接报错拦下这次提交：

```bash
$ kubectl apply -f mysql-sts.yaml
The StatefulSet "mysql" is invalid: spec: Forbidden: updates to statefulset spec for fields other than 'replicas', 'ordinals', 'template', 'updateStrategy', 'persistentVolumeClaimRetentionPolicy' and 'minReadySeconds' are forbidden
```

面对这条明确的拒绝报错，正确的做法是先确认底层 StorageClass 支持 `allowVolumeExpansion: true`，然后直接用 `kubectl patch pvc` 去修改已经生成出来的 `data-mysql-0`、`data-mysql-1`、`data-mysql-2` 这三张 PVC 的容量声明（后续新扩出来的序号如果确实需要统一使用新规格，则只能在评估迁移成本后重建 StatefulSet）。

第三，如果你在手工排查或用 `kubectl delete statefulset mysql --cascade=orphan` 做控制面迁移时，不小心留下了带着旧模板名字的孤儿 Pod 和孤儿 PVC，新重建的同名 StatefulSet 在遇到已经存在却不属于自己的同名孤儿 Pod 时会报出接管冲突并卡住。

这时务必记住标准的恢复顺序是先删掉孤儿 Pod（PVC 会保留不会丢数据），让新 StatefulSet 按序号重新建出 Pod 并挂回原有的 PVC，而绝不能反过来直接拿掉 PVC 上的保护性 `kubernetes.io/pvc-protection` Finalizer 强删正在挂载的卷——那会留下一个底层仍被宿主机挂载、控制面上却已无 PVC 指向的幽灵 PV。

## 控制器状态机与分段灰度：OrderedReady、Parallel 与 partition 推演

把「网络身份」和「持久化盘」这两块基石彻底钉牢之后，现在我们终于可以钻进控制器的内部，看看 StatefulSet 在动态时间轴上到底是怎么一步步调谐一个三节点有状态集群的。

如果你把 `pkg/controller/statefulset/stateful_set_control.go` 里的核心函数 `updateStatefulSet` 剥掉边界校验和日志逻辑，它的主干其实可以抽象成下面这样一段非常清晰的控制流伪代码：

```go
func updateStatefulSet(sts *appsv1.StatefulSet, pods []*v1.Pod) error {
    // 1. 按当前声明的 replicas 切分 Pod 桶：0..replicas-1 归入保留区，>= replicas 归入待缩容区
    replicas := make([]*v1.Pod, *sts.Spec.Replicas)
    condemned := []*v1.Pod{}
    for _, pod := range pods {
        if ord := getOrdinal(pod); ord >= 0 && ord < *sts.Spec.Replicas {
            replicas[ord] = pod
        } else {
            condemned = append(condemned, pod) // 倒序排序待删
        }
    }

    // 2. 第一优先级：正序遍历 0..replicas-1，补齐缺失 Pod 或推进处于失败/待建状态的序号
    for i := 0; i < len(replicas); i++ {
        if replicas[i] == nil {
            createPod(sts, i) // 先确保对应的 PVC 已创建并写入引用
            if !isMonotonic(sts) { continue }
            return nil // OrderedReady 模式下只要建了一个新 Pod 就立刻返回等下轮通知
        }
        if !isRunningAndReady(replicas[i]) && isMonotonic(sts) {
            return nil // 只要前面还有任何一个序号没 Ready，绝不往后创建也不做缩容和更新
        }
    }

    // 3. 第二优先级：所有 0..replicas-1 都已经妥当后，倒序清理 condemned 里的多余缩容 Pod
    for i := len(condemned) - 1; i >= 0; i-- {
        deletePod(condemned[i])
        if isMonotonic(sts) { return nil } // OrderedReady 模式下等前一个彻底删完再删下一个
    }

    // 4. 第三优先级：只有既不缺副本也不多余时，才执行滚动更新（从 replicas-1 倒序到 partition）
    if sts.Spec.UpdateStrategy.Type == appsv1.RollingUpdateStatefulSetStrategyType {
        for target := len(replicas) - 1; target >= *sts.Spec.UpdateStrategy.RollingUpdate.Partition; target-- {
            if getRevision(replicas[target]) != updateRevision {
                deletePod(replicas[target]) // 严格先删后建，删除后留空位由下一轮第 2 步按新模板重建
                return nil
            }
            if !isHealthyForUpdate(replicas[target]) {
                return nil // 卡在某个序号未就绪时，整条更新链在此停住等待
            }
        }
    }
    return nil
}
```

把上面这段不到四十行的控制逻辑从头到尾顺一遍，StatefulSet 几乎所有看似神秘的线上行为都会在一瞬间变得透明起来：

首先看步骤 2 的正向创建与阻塞条件。在默认的 `OrderedReady`（代码里的 `isMonotonic == true`）模式下，控制器从 `0` 开始往后扫，只要发现第 `i` 号位置空缺就先建第 `i` 号 Pod（并事先建好对应的 PVC），然后立刻 `return` 等待下一次 Informer 事件唤醒；哪怕第 `i` 号 Pod 已经建出来了，只要它还没有进入 `Running` 且通过 `readinessProbe` 维持了 `minReadySeconds`（默认 0 秒）成为 `Ready`，控制器照样会直接 `return`。

换句话说，在三节点 `mysql` 集群里，必须等 `mysql-0` 真正就绪后才会建 `mysql-1`，等 `mysql-1` 就绪后才会建 `mysql-2`；一旦 `mysql-1` 因为存储卷找不到或者启动报错卡住，`mysql-2` 就压根不会被创建。

这里有一个生产环境里极易把有序保证废掉的细节：很多团队习惯把数据库或中间件的 `readinessProbe` 随便配成一个 `tcpSocket: port: 3306`，结果 MySQL 进程刚启动、端口刚打开但还在后台漫长地重放 InnoDB Redo Log（此时根本不接正常查询请求）时，探针就绿了，导致控制器立刻以为 `mysql-0` 已经完全可用而直接拉起从库 `mysql-1`，结果从库连主库全量报错退出。

因此，有状态应用的 `readinessProbe` 必须真实检查服务是否可接收业务请求（例如执行 `mysqladmin ping`），并且在启动后需要加载内存或重放日志的场景下配合 `minReadySeconds`（例如设成 `30` 或 `60`）挡掉「启动瞬间绿了马上又崩溃」的假就绪版本。

再看步骤 2 和步骤 3 在 `podManagementPolicy: Parallel` 下的变化。并非所有有状态系统都像单主数据库这样需要严格排着队一个一个起、一个一个死；比如部署一个 12 节点的 Redis Cluster 或者分布式分片缓存时，各节点之间没有主从启动依赖，完全靠 Gossip 协议自组织，如果每个节点启动花 40 秒，`OrderedReady` 光首次上线就得等足足 8 分钟。

一旦在创建时把 `spec.podManagementPolicy`（同样是不可变字段）设为 `Parallel`，上面伪代码里的 `if isMonotonic(sts)` 条件全部变成 `false`，控制器就会一口气把缺失的 Pod 全部并发建出来，缩容时也一口气把 `condemned` 里的多余 Pod 全部并发删掉。

不过，仔细对照上面伪代码的第 4 步，你立刻能看穿一个最常被传错的语义不对称陷阱：**`podManagementPolicy: Parallel` 只并行化创建与缩容，绝不会把滚动更新变成并行。**

哪怕你开启了 `Parallel`，只要来到第 4 步 `RollingUpdate`（滚动更新）阶段，控制器依然会固执地从最大序号 `replicas - 1` 往 `0` 倒序推进（即先更新 `mysql-2`，等它重新进入 `Ready` 后再更新 `mysql-1`，最后才去碰主库 `mysql-0`）。

不仅如此，在升级单个序号（例如把 `mysql-2` 从 `v1` 升到 `v2`）的瞬间，第 4 步做的动作只有 `deletePod(replicas[target])`——StatefulSet 控制器先把旧的 `mysql-2` 删掉，等到下一个调谐周期它彻底消失在 `replicas[2]` 槽位里变成 `nil` 之后，再由第 2 步顺理成章地用新模板建出同名新 Pod 并挂回原来的 `data-mysql-2` PVC。

**同一序号严格「先删后建」，正是 StatefulSet 滚动更新与 Deployment 滚动更新最本质的分水岭。** Deployment 可以依靠 `maxSurge` 先起新副本再删旧副本实现零中断，而 StatefulSet 因为同一个序号绝对不能有两个同名 Pod 同时去抢一块 `ReadWriteOnce` PVC，所以每一个序号在升级时必然存在一段不可用窗口。

在真实集群排障时，这套严格的串行状态机还常常会以另一种形式出现在值班视野里，那就是 OrderedReady 在创建或扩容中途「卡死」。

假如你执行 `kubectl get pods` 发现只起了 `mysql-0`，而 `mysql-1` 永远不见踪影，这并不是控制器出了 Bug，而是它宁可停在半路也不肯破坏拓扑的自我保护。遇到这种卡顿，正确的排查顺序永远是盯住当前存在的最大序号 Pod（也就是 `mysql-0`）的事件日志：如果看到 `Pending` 且事件提示 `waiting for first consumer to be created before binding`，说明 StorageClass 启用了 `WaitForFirstConsumer` 延迟绑定，而 `mysql-0` 自身因节点资源、亲和性或污点调度不上导致 PVC 与 Pod 互相死等；如果看到 `ContainerCreating` 伴随 `Multi-Attach error`，说明旧节点上的卷尚未卸载完毕；如果看到 `Running` 却一直 `0/1 Ready`，则多半是 `readinessProbe` 探针阈值或初始化参数出了问题。在找到真正卡点之前，千万不要为了图快去改成 `Parallel` 绕开有序约束，否则依赖前序成员完成初始化的集群会在没有主节点的情况下直接写乱状态。

如果一套 12 副本的 Kafka 集群单台优雅关闭加重启和日志加载需要 150 秒，那么在默认 `maxUnavailable: 1` 下整套升级窗口就接近 30 分钟；为此 Kubernetes v1.24 通过 KEP-961 引入了 `maxUnavailable` 字段（在后续版本逐步演化为 Beta），调大它之后允许跨越多个序号并行先删后建以缩短总维护时长，但即便如此，同一个序号内部依然必须严格先删后建，绝不能突破独占卷的物理红线。

同样从伪代码第 2 步与第 4 步的先后顺序还能推导出一条运维戒律：如果在扩缩容还没有走完的时候顺手改了容器镜像，控制器会先执行完第 2 步或第 3 步把副本数补齐或裁齐，然后再开始第 4 步的滚动更新；在扩容未完时改模板，新出来的较高序号 Pod 会直接用上新模板，导致集群短暂出现「低序号跑旧版、中间在滚动、高序号已跑新版」的混合状态，因此扩缩容和版本发布在生产操作中一定要错开执行。

正因为有状态应用的滚动更新天然带着单实例停机窗口，而且一旦改坏了某个版本的参数就可能连累整座数据库，StatefulSet 在 `spec.updateStrategy.rollingUpdate` 下为我们设计了一把极为精细的手术刀：`partition`（分段更新阈值）。

要看透 `partition` 的威力，我们直接在下面这张图里把一套三节点集群从「预先备妥新模板」到「分段灰度放行」的完整推演走一遍：

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant OP as "运维工程师"
    participant CTRL as "StatefulSet 控制器"
    participant P2 as "mysql-2（从库）"
    participant P1 as "mysql-1（从库）"
    participant P0 as "mysql-0（主库）"

    Note over OP,P0: "初始态：三节点均为 v1（currentRevision）"
    OP->>CTRL: "1. 更新镜像为 v2，同时设 partition=3（等于 replicas）"
    Note over CTRL,P0: "无任何序号 >= 3，所有 Pod 保持 v1 纹丝不动"
    OP->>CTRL: "2. 下调 partition=2（放行 ordinal >= 2）"
    CTRL->>P2: "删除旧 mysql-2（v1），等待卸载卷与完全终止"
    CTRL->>P2: "用 v2 重建 mysql-2 并挂载原 data-mysql-2，等待 Ready"
    Note over OP,P2: "观察 mysql-2（v2）在真实主从复制下的稳定性"
    OP->>CTRL: "3. 验证通过，下调 partition=1（放行 ordinal >= 1）"
    CTRL->>P1: "先删旧 v1 再建新 v2，挂载 data-mysql-1，等待 Ready"
    OP->>CTRL: "4. 下调 partition=0（全量放行）"
    CTRL->>P0: "最后更新主库 mysql-0 至 v2"
```

图 4 三节点 StatefulSet 利用 `partition` 实现分段灰度与「先删后建」逆序更新的推演时序

从上图中不难看出 `partition` 的核心语义：在 `RollingUpdate` 策略下，控制器永远只用新模板（`updateRevision`）去更新那些序号大于或等于 `partition` 的 Pod，而所有序号严格小于 `partition` 的 Pod 都会被死死锁在旧版本上——哪怕你手误删掉了一个序号小于 `partition` 的 Pod，控制器也会老老实实地按照旧版本的 `ControllerRevision` 重新把它拉起来。

在实际发布生产级有状态系统时，这套机制衍生出了一种非常稳健的标准灰度流程：

```yaml
spec:
  replicas: 3
  updateStrategy:
    type: RollingUpdate
    rollingUpdate:
      partition: 2
```

首先，工程师在把新镜像写进 `spec.template` 的同一时间，先将 `partition` 设为 `3`（等于当前 `replicas` 数量）或者 `2`（只放行最后一个从节点 `mysql-2`）。这样一来，核心主库 `mysql-0` 和另一个从库 `mysql-1` 纹丝不动，只有最边缘的 `mysql-2` 会被先删后建升级到 `v2`，在真实线上流量与主从同步环境下接受观察；确认新版本与旧主库之间的复制协议完全兼容之后，再把 `partition` 依次调小成 `1` 和 `0`，最终才动手升级主节点 `mysql-0`。

不过在使用 `partition` 和排查卡住的滚动更新时，有两个在生产环境里最容易混淆的操作事实必须牢记：

第一，「把 `partition` 从 1 调回 3」并不是回滚。假如 `mysql-2` 和 `mysql-1` 已经更新成了 `v2` 并跑出了 Bug，此时你仅仅把 `partition` 调回 `3` 只能止血（阻止继续动 `mysql-0`），绝不会把已经升级成 `v2` 的 `mysql-2` 和 `mysql-1` 自动降级回 `v1`。

而且和 Deployment 不同，StatefulSet 控制器的每次模板变更虽然同样会留下名为 `<sts-name>-<hash>` 的 `ControllerRevision` 对象（保留数量受 `revisionHistoryLimit` 控制，默认 10 份）供你比对每只 Pod 的 `controller-revision-hash` 标签，但客户端并没有为 StatefulSet 提供像 Deployment 那样靠重新激活旧 ReplicaSet 完成的「一键按历史版本回滚」动作——如果要真正把坏掉的 `mysql-2` 和 `mysql-1` 退回旧版本，你必须把 `spec.template` 的内容改回旧版，让控制器再走一轮新的逆序先删后建滚动更新。

第二，如果某一次滚动更新卡在了中间序号（例如 `mysql-1` 新版启动失败），控制器不会触发任何自动回滚，整个工作负载会静悄悄地停在「`mysql-2` 已是 `v2`，`mysql-1` 卡死，`mysql-0` 仍是 `v1`」的长期混合版本状态，而且由于集群整体可用副本数可能仍然达标，很多告警甚至都不会响。日常巡检和发布后验收时，养成用下面三条指令逐层核对的习惯至关重要：

```bash
$ kubectl rollout status statefulset/mysql --timeout=30s
$ kubectl get statefulset mysql -o jsonpath='{.status.currentRevision}{" -> "}{.status.updateRevision}{" (updated="}{.status.updatedReplicas}{"/"}{.status.replicas}{")\n"}'
$ kubectl get pods -l app=mysql -o custom-columns='NAME:.metadata.name,READY:.status.containerStatuses[0].ready,IMAGE:.spec.containers[*].image,REV:.metadata.labels.controller-revision-hash,DELETING:.metadata.deletionTimestamp'
```

跑完这三条指令后，把目光集中在最后一张表输出的三列上：如果某序号的 `IMAGE` 还是旧镜像，说明控制器停在了它前面那个更大的序号；如果 `IMAGE` 已是新镜像而 `READY` 为 `false`，说明就卡在当前这只 Pod 的启动或探针上；如果某一只 Pod 的 `DELETING` 列带着时间戳长期挂在那里，说明控制器其实是在等旧 Pod 卸载卷或执行 `preStop` 完全消失，此时千万不要盲目强杀。

第三，对于像核心共识集群这样连「逐个自动往下推」都不放心、希望每一次重启升级都必须由值班 DBA 人工发令的场合，可以把 `updateStrategy.type` 改成 `OnDelete`。在 `OnDelete` 模式下，哪怕你修改了 `spec.template` 里的镜像版本，控制器也不会自动删掉任何一只正在跑着的 Pod，只有当你手工执行 `kubectl delete pod mysql-2`（或者节点维护驱逐该 Pod）时，控制器才会按新模板把它重建出来；它的代价也很明显——不仅 `kubectl rollout status` 无法准确告诉你还剩多少台未升级，而且一旦未来哪台宿主机被例行 `drain` 驱逐了 `mysql-0`，那个原本还没轮到升级的主库就会「顺手」被新模板给升级掉。

为了让前面两篇文章与本篇的核心工作负载差异一目了然，我把 `Deployment` 与 `StatefulSet` 在关键机制上的对照整理成了下面这张表：

| 对比维度 | Deployment（无状态副本集） | StatefulSet（有状态副本集） |
| :--- | :--- | :--- |
| 实例命名与身份 | 随机哈希后缀（`web-5c2b9f7d4-a9mx`），完全等价 | 固定连续序号（`mysql-0`、`mysql-1`），身份不可互换 |
| 网络发现机制 | 靠普通 `ClusterIP` Service 做随机负载均衡 | 强依赖 `Headless Service`（`clusterIP: None`），提供 `<pod>.<svc>` Pod 级 DNS |
| 存储绑定模型 | 所有副本共享同一卷或临时目录，无单实例持久绑定 | `volumeClaimTemplates` 生成 `<tpl>-<sts>-<ordinal>` 独占 PVC，缩容默认保留 |
| 创建与缩容顺序 | 并发创建、无序销毁 | 默认 `OrderedReady`（创建 `0→N-1` 等 Ready，缩容 `N-1→0`）；可选 `Parallel` |
| 滚动更新机制 | 借助新旧两个 ReplicaSet，支持 `maxSurge` 先建后删零中断 | 逆序 `N-1→0` 更新，同一序号严格先删后建，支持 `partition` 分段灰度与 `OnDelete` |
| 版本回滚能力 | 直接调大旧 ReplicaSet 副本数快速回退 | 仅记录 `ControllerRevision`，无独立旧集，需改回旧 `spec.template` 重新滚动 |

## StatefulSet 的能力边界：它只管身份与盘，不管应用状态机

推演到这里，我们已经看清了 StatefulSet 在网络身份、存储绑定与有序编排上的全部机制，然而在真正把有状态集群推向生产之前，还有一块最容易让工程师产生错觉的认知拼图必须拼上：StatefulSet 究竟不负责做什么。

在真实生产环境里，最常见的一类架构误判就是「既然上了 StatefulSet，那我的 MySQL 高可用和主从切换就交给 Kubernetes 自动搞定了」。

事实上，这是一个极其危险的误解。让我们回到最初的那个三节点 MySQL 场景：假设深夜 3 点，承载着主库 `mysql-0` 的那台物理宿主机因为电源模块损坏突然彻底断电了。

此时 Kubernetes 控制面和 StatefulSet 控制器眼里看到的是什么呢？在大约 40 秒到数分钟的心跳超时之后，节点控制器把故障节点标记为 `NotReady`，随后驱逐控制器给跑在这台节点上的 `mysql-0` 打上 `deletionTimestamp` 准备迁移；可是 StatefulSet 控制器自己既不懂什么是 MySQL 的主从复制协议，也不知道现在应该把 `mysql-1` 还是 `mysql-2` 提升为新的写入主库——在 StatefulSet 的世界里，根本就不存在「主库」和「从库」这两个词，它只认识 `0`、`1`、`2` 这三个冰冷的序号。

甚至如果我们在容器启动脚本里写死了一段土办法：「只要发现自己的 `HOSTNAME` 以 `-0` 结尾就当主库初始化，否则就去连 `-0` 当从库」，一旦 `mysql-0` 宕机并重新在一台健康节点上拉起来，由于这只新 Pod 的名字依然叫 `mysql-0`，它甚至可能会在已经失去最新事务日志的情况下强行把自己再宣布为主库，造成毁灭性的双主脑裂与数据回滚。

**StatefulSet 只负责交付与具体业务无关的基础设施骨架，而主从切换、数据同步和成员重平衡必须交给应用自身或上层 Operator。** 谁当主库、主库挂了选谁接任、集群扩容后如何触发 Kafka 分区重平衡或执行 `etcdctl member add/remove`、数据如何定期做一致性快照备份，这些带着强领域知识的状态机转换，全都不归 StatefulSet 管，否则通用的编排控制器就会退化成某个特定数据库的专用胶水代码。

更具体地说，对于以 `etcd` 或 `Kafka` 为代表的共识与分片系统，缩容和扩容时还会遇到两层仅靠改 `replicas` 解决不了的应用层算术：第一层是成员列表对账——当你把三节点 etcd 缩成两节点时，虽然 `etcd-2` 的 Pod 没了，但 etcd 集群内部的 Raft 成员列表里依然记着 `etcd-2` 的 Member ID，如果你没有在应用层提前执行 `etcdctl member remove`，后续再扩回三节点时新 `etcd-2` 带着空白或错配数据重新加入就会被集群直接拒绝；第二层是容错余量的隐形降级——三节点共识集群的多数派（Quorum）是 2，能容忍 1 台节点宕机，而一旦缩成两节点，多数派依然是 2，此时任何一台节点离线都会让整个集群瞬间丧失写入能力。这些关乎数据一致性的决策，正是 CloudNativePG、Strimzi Kafka Operator 等项目虽然底层仍然依赖或借鉴 StatefulSet 的确定性原语、上层却必须由专门的自定义控制器来驾驶集群状态的根本原因。

如果反过来问一句：既然 StatefulSet 这么好用，那我干脆把全集群的无状态 Web 服务也一律写成 StatefulSet 行不行？

答案同样是否定的。强行用 StatefulSet 跑无状态服务，不仅白白丧失了 `maxSurge` 零中断升级的能力，还会被串行启停、无法按需随 HPA 快速横向打散以及冗余的序号语义拖垮交付效率；一句话总结选型判据就是——**只有当应用需要固定序号身份、独立持久化卷或先启后停依赖时，才轮到 StatefulSet 出场。** 如果三个条件全是否定的，老老实实使用 Deployment 永远是成本最低、故障隔离最好的选择。

除了应用层状态机与选型边界之外，在使用 StatefulSet 时，还有三个源自「底层基础设施与存储拓扑」的硬约束会在节点故障与日常维护时集中暴露出来：

第一个约束，是存储后端的类型直接决定了节点失联时的恢复路径与脑裂风险。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    FAIL["承载 mysql-0 的宿主机失联"] --> TYPE{"volumeClaimTemplates 后端存储类型"}
    TYPE -->|"单可用区网络块存储（EBS / Ceph RBD）"| NET["可跨节点挂载但仅限同可用区<br/>原节点确认终止后在同区健康节点重建"]
    TYPE -->|"跨区网络文件系统（NFS / CephFS）"| FS["任意健康节点均可重建<br/>需由应用层保证并发写安全"]
    TYPE -->|"本地盘（Local PV）"| LOC["PV 带 nodeAffinity 钉死在原节点<br/>节点不恢复则 Pod 永卡 Pending"]

    NET --> FORCE{"未确认旧节点死亡就执行 --force 强删"}
    FORCE -->|"有服务端 Fencing 锁"| MA["新 Pod 卡在 Multi-Attach error<br/>勉强保住数据不被双写"]
    LOC --> BAD["若强删 Pod 再删 PVC 救急<br/>将产生空盘加入集群破坏一致性"]

    classDef fail fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef safe fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class FAIL,TYPE,FORCE fail
    class NET,FS,MA safe
    class LOC,BAD bad
```

图 5 节点失联场景下不同存储后端对 StatefulSet Pod 重建与脑裂风险的影响

如上图所示，假如你的 `volumeClaimTemplates` 背后对接的是跨主机可达的网络块存储（如 Ceph RBD、AWS EBS），当 `worker-node-1` 节点物理宕机时，只要确认节点已下线且旧卷完成了卸载（Detach），新的 `mysql-0` 就可以顺利调度到同可用区内的健康节点上重新挂载同一块 `data-mysql-0` 卷。

但在真实故障中，节点往往只是因为网络分区跟 API Server 失联了（节点上的 kubelet 不可达，而里面的 `mysql-0` 进程其实还在拼命往磁盘写数据），此时集群里的 `mysql-0` 会一直卡在 `Terminating` 状态；由于 StatefulSet 严格禁止同一序号存在两只 Pod，控制器会一直死等这只 `Terminating` 的旧 Pod 彻底消失才肯创建新 Pod。

这时候，千万不要忍不住立刻执行 `kubectl delete pod mysql-0 --force --grace-period=0`：如果旧节点其实没死，强删会瞬间造出两只同名 `mysql-0`；支持 Fencing 锁的网络块存储还能靠 `Multi-Attach error` 拦住第二个挂载请求，而如果你的应用用的是高性能本地盘（Local PV），本地盘通过 PV 的 `nodeAffinity` 把盘钉死在原宿主机上，节点失联后新 Pod 只会触发 `node(s) had volume node affinity conflict` 死等在 `Pending`，强删加重建卷只会造出一只空盘实例毁掉整个集群的共识或复制状态。

第二个约束，是可用区（AZ）与跨节点打散必须在调度层显式声明。StatefulSet 自身没有任何「必须把三个副本分散到三个机房或三台机器」的内置策略，默认调度器完全可能把 `mysql-0` 和 `mysql-1` 塞在同一台大内存宿主机上；因此生产级的有状态 StatefulSet 清单，通常都需要额外配置 `podAntiAffinity` 或 `topologySpreadConstraints` 来强制打散故障域，同时牢记云盘通常属于单可用区资源，一旦建在某个可用区里就无法在节点容量不足时自动跨区迁移。

第三个约束，是 `PodDisruptionBudget`（PDB）的保护盲区。为了防止运维人员执行 `kubectl drain` 排空节点维护宿主机时，一口气把 3 节点集群里的 2 个副本同时赶走导致多数派仲裁（Quorum）丢失，我们通常会为 StatefulSet 配上一份设置 `minAvailable: 2` 的 PDB。

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: mysql-pdb
spec:
  minAvailable: 2
  selector:
    matchLabels:
      app: mysql
```

这段配置能够把自愿驱逐的并发破坏牢牢锁在安全线内，但这里有三条边界必须同时看清：首先，PDB 拦截的仅仅是通过 Eviction API 发起的自愿中断（如 `kubectl drain`、Cluster Autoscaler 缩容），对于 StatefulSet 自己发起的滚动更新、人工缩容 `replicas`、手工 `kubectl delete pod` 以及非自愿的节点断电与 OOM Kill，PDB 一概管不着；其次，如果两个节点上的 `drain` 在同一瞬间并发发起，PDB 计数并不是分布式互斥锁，依然存在同时放行击穿多数派的隐患；最后，如果某个序号本身长期卡在 `Pending` 或不健康状态且占用了不可用名额，在 Kubernetes v1.27 之前往往会直接把 `drain` 死锁住（现代版本提供了 `unhealthyPodEvictionPolicy: AlwaysAllow` 缓解）。

因此，有状态集群的节点维护，永远应当坚持「一次只维护一个节点、等集群内部成员状态与同步延迟完全恢复绿色后再动下一台」的串行铁律。

## 总结

在今天这篇文章中，我为你详细讲解了 Kubernetes 项目是如何通过 StatefulSet 解决有状态应用编排难题的完整原理与工程边界。

回过头来看，StatefulSet 的设计精髓并没有去硬编码任何复杂数据库的运维逻辑，而是非常克制地从底层把「有状态」拆解成了拓扑状态与存储状态两条主线，并用一个从 `0` 开始连续递增的不可变序号将它们锁在一起：

- 针对拓扑状态，StatefulSet 通过确定性的 `<sts-name>-<ordinal>` 命名、强制绑定的 `Headless Service`（`clusterIP: None`）和 Pod 级 DNS A 记录，让每一号实例在经历重建和 IP 变化之后依然保有一成不变的网络身份，同时以 `OrderedReady`（或面向对等集群的 `Parallel`）护航启停顺序，并用 `partition` 实现可控的分段灰度先删后建滚动升级；
- 针对存储状态，StatefulSet 通过 `volumeClaimTemplates` 为每个序号自动生成 `<tpl>-<sts>-<ordinal>` 独占 PVC，以默认保留孤儿 PVC 的保守策略防范数据误删，并在现代版本中提供 `persistentVolumeClaimRetentionPolicy` 供不同环境按需开启自动回收。

与此同时，我们也划清了最关键的边界：StatefulSet 交付的是确定性的名字、顺序和盘，而应用层的主从选举、数据同步、成员变更与跨可用区容灾必须交由应用自身或上层 Operator 接管；同时在节点失联与维护窗口里，不同存储后端（网络块盘、共享文件系统与本地盘）直接决定了能否跨节点重建以及强删操作的脑裂风险，必须严格遵守单节点串行维护原则。而在下一篇 [[云原生/Kubernetes核心原理与架构/11 DaemonSet、Job 与 CronJob——节点守护与离线批处理编排模型|DaemonSet、Job 与 CronJob]] 中，我们将把视角从「按副本数算账的长期在线服务」彻底移开，去看一看当期望状态锚定在集群节点集合与一次性批处理目标上时，Kubernetes 的控制器模型又会演化出怎样截然不同的编排形态。

## 参考资料

1. Kubernetes Official Documentation, *StatefulSets*: https://kubernetes.io/docs/concepts/workloads/controllers/statefulset/
2. Kubernetes Official Documentation, *StatefulSet Basics*: https://kubernetes.io/docs/tutorials/stateful-application/basic-stateful-set/
3. Kubernetes Official Documentation, *Headless Services & DNS for Services and Pods*: https://kubernetes.io/docs/concepts/services-networking/dns-pod-service/
4. Kubernetes Enhancement Proposal KEP-1847, *Auto-remove StatefulSet PVCs (StatefulSetAutoDeletePVC)*: https://github.com/kubernetes/enhancements/tree/master/keps/sig-apps/1847-autoremove-statefulset-pvcs
5. Kubernetes Enhancement Proposal KEP-961, *maxUnavailable for StatefulSet*: https://github.com/kubernetes/enhancements/tree/master/keps/sig-apps/961-maxunavailable-for-statefulset
6. Kubernetes Official Documentation, *Pod Disruption Budgets (Disruptions)*: https://kubernetes.io/docs/concepts/workloads/pods/disruptions/
7. Kubernetes Source Code, `pkg/controller/statefulset/`: https://github.com/kubernetes/kubernetes/tree/master/pkg/controller/statefulset
