---
title: "04 声明式 API 的真正含义——从 kubectl apply、PATCH 合并到 Server-Side Apply"
date: 2026-12-16
tags: [Kubernetes, 云原生, API Server, 控制器模式]
keywords: [声明式API, kubectl apply, Strategic Merge Patch, Client-Side Apply, Server-Side Apply, managedFields, observedGeneration]
aliases: [声明式API的真正含义, Server-Side Apply原理, kubectl apply与PATCH合并]
---

# 04 声明式 API 的真正含义——从 kubectl apply、PATCH 合并到 Server-Side Apply

**摘要：**

在掌握了 Pod 这只最小调度单元的设计之后，很多人第一次动手用 YAML 部署应用时，都会顺理成章地认为「把命令行参数写进 YAML 文件交给集群」就是 Kubernetes 标榜的声明式 API。本文从破除这一常见误区出发，沿着「命令式配置操作 → 多写端 PATCH 合并 → Client-Side Apply 三路合并天花板 → Server-Side Apply 字段所有权 → Spec/Status 契约」的演进主线，彻底讲透声明式 API 的工程实质。文章先通过对比 `kubectl replace`（HTTP `PUT` 全量覆盖）与 `kubectl apply`（HTTP `PATCH` 局部合并）在底层协议上的本质分歧，并以 Mutating Admission Webhook 自动注入 Sidecar 与早年 Initializer 机制为例，对比 JSON Patch、JSON Merge Patch 与 Strategic Merge Patch 如何依靠 `patchMergeKey` 解决嵌套数组追加与删除冲突；随后拆解早期 `last-applied-configuration` 注解在 256 KiB 注解上限、多端覆盖拉锯战、CRD 列表退化以及客户端语言割裂上的四大结构性缺陷；最后深入现代 Kubernetes 标配的 Server-Side Apply 机制，逐行剖析 `metadata.managedFields` 的 `FieldsV1` 编码、`Apply` 排他与 `Update` 共管语义、`+listType=map` 列表契约、`ApplyConfiguration` 指针构造器，以及 `generation` 与 `observedGeneration` 背后的「意图即契约」系统观与异步协调边界。

## 破除迷思：写 YAML 并不等于声明式 API

今天我和你分享的主题是：声明式 API 的真正含义，以及它从早期 `kubectl apply` 走到现代 Server-Side Apply 的完整演进脉络。

在上一篇 [[云原生/Kubernetes核心原理与架构/03 为什么我们需要 Pod——从进程组、Infra 容器到原生 Sidecar 设计模式|03 为什么我们需要 Pod]] 中，我为你详细讲解了 Kubernetes 为什么要在容器之外再封装出一层 Pod 对象，把进程组、共享命名空间和原生 Sidecar 生命周期装进这个集装箱的「吊环」里。

既然手里已经有了 Pod 和控制器这些趁手的编排对象，接下来我们自然要面对一个更根本的问题：我们究竟应该用什么样的方式，把这些对象的定义交给 Kubernetes 集群去运行和修改？

相信你只要用过一段时间的 Kubernetes，一定在各种技术分享里听过一个高频词，叫作「声明式 API（Declarative API）」。而在大多数初学者的印象里，既然在 Docker Swarm 里我们要敲命令行参数，而在 Kubernetes 里我们要写一份长长的 YAML 文件，那么「写 YAML 文件」这件事本身，大概就是所谓的声明式 API 了。

**不过，哪怕你每天都在写 YAML 文件，你的用法依然可能只是命令式操作。**

为了把这件事彻底掰扯清楚，我们不妨把几条最常见的操作命令摆在一起做个对照，看看它们到底把什么指令发给了集群。

早年在 Docker Swarm 这类编排工具里，创建一个双副本的 Nginx 服务并把它升级到新版本，你需要依次执行下面这两条终端命令：

```bash
$ docker service create --name nginx --replicas 2 nginx:1.25
$ docker service update --image nginx:1.27 nginx
```

这两行命令的意图再直白不过：第一条告诉服务端「现在创建一个服务」，第二条告诉服务端「现在把镜像更新成 1.27」。这种直接向系统发出一条条动作指令的交互方式，我们称之为「命令式命令行操作（Imperative Command）」。

现在我们把场景切回 Kubernetes，按照很多入门教程里的做法，在本地新建一个 `nginx-deployment.yaml` 文件，里面声明了一个双副本的 Nginx Deployment 对象：

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: nginx-deployment
spec:
  replicas: 2
  selector:
    matchLabels:
      app: nginx
  template:
    metadata:
      labels:
        app: nginx
    spec:
      containers:
      - name: nginx
        image: nginx:1.25
        ports:
        - containerPort: 80
```

写完之后，你在终端里执行 `kubectl create` 把它提交给 `kube-apiserver`，两个 Nginx Pod 很快就会在集群里调度并运行起来。

```bash
$ kubectl create -f nginx-deployment.yaml
deployment.apps/nginx-deployment created
```

几天后，业务需要把 Nginx 升级到 `1.27`，于是你打开本地的 `nginx-deployment.yaml`，把 `image` 字段改成 `nginx:1.27`，接着在终端里敲下 `kubectl replace` 命令来完成更新：

```bash
$ kubectl replace -f nginx-deployment.yaml
deployment.apps/nginx-deployment replaced
```

从表面结果来看，集群里的 Pod 确实顺利滚动更新成了 `nginx:1.27`，而且你的改动也完整记录在了本地 YAML 文件里。不过，只要你稍加试探就能发现不对劲的地方：如果你不小心在流水线里第二次重复执行了 `kubectl create -f nginx-deployment.yaml`，`kube-apiserver` 会立刻抛出一个 `Error from server (AlreadyExists)` 的报错拒绝执行，因为 `create` 代表的是一次性的动作指令，而不是对目标状态的幂等描述。

那么，这种「先 `kubectl create`，修改本地文件后再 `kubectl replace`」的工作流，真的就是 Kubernetes 所推崇的声明式 API 吗？

**并不是，这种用法只是「命令式配置文件操作」。**

它只不过是把原本写在命令行里的 `--replicas 2` 和 `--image nginx:1.27` 挪进了一份静态 YAML 文件里，再由客户端向服务端发起一次动作指令罢了。这种工作流天然要求操作者手里的本地文件必须时刻与线上全量状态保持一致，一旦集群里有其他组件在后台悄悄修改过对象，本地文件就立刻成了过时的脏副本。

要验证这个判断，我们只需要把 `kubectl` 的 `--v=8` 调试日志打开，看一眼 `kubectl replace` 真正发往 `kube-apiserver` 的 HTTP 请求，真相立刻就会水落石出：

```http
PUT /apis/apps/v1/namespaces/default/deployments/nginx-deployment HTTP/1.1
Content-Type: application/json

{
  "apiVersion": "apps/v1",
  "kind": "Deployment",
  "metadata": { "name": "nginx-deployment", "resourceVersion": "10482" },
  "spec": { ... }
}
```

可以看到，`kubectl replace` 底层发送的是一个标准的 HTTP `PUT` 请求，它的语义是「整份全量覆盖替换」。当你执行 `replace` 时，客户端必须先从服务端读回当前完整的线上对象拿到 `resourceVersion`，或者在本地文件里携带完整状态，再把本地这份 JSON 整体覆盖写回 etcd。

麻烦马上就来了。假如就在你读取线上对象到发出 `PUT` 请求这短短几十毫秒之间，集群里的 HPA（HorizontalPodAutoscaler）控制器正好根据流量高峰把 `spec.replicas` 从 `2` 调到了 `6`，或者某个平台组件刚刚往 `metadata.annotations` 里写进了一行审计标记，那么你的 `PUT` 请求就会陷入两难境地：要么因为提交的 `resourceVersion` 已经过期而直接撞上 `409 Conflict` 失败；要么假如你在本地覆盖了最新版本号强行写入，HPA 刚刚调整好的 `replicas: 6` 和其他组件的注解就会被这一记全量替换抹得一干二净。更危险的是有些工程师为了绕过不可变字段校验去执行 `kubectl replace --force`，这在底层其实是先发 `DELETE` 删掉旧对象再发 `POST` 重新创建，不仅导致旧 Pod 全部中断重建，连对象的 `metadata.uid` 和 Service 分配的 `ClusterIP` 都会跟着一起换掉。

现在，关键来了。如果在同样的场景下，我们把刚才的两条命令换成 `kubectl apply -f nginx-deployment.yaml`，表面上也是写一份 YAML 再敲一条命令，底层到底发生了什么截然不同的事情呢？

答案就藏在它发出的 HTTP 方法和路径语义里：`kubectl apply` 在对象尚不存在时会发出 `POST` 完成创建，而在对象已经存在时，它发出的并不是全量替换的 `PUT` 请求，而是一个局部合并的 `PATCH` 请求。更重要的是，即便你把完全相同的 `kubectl apply -f nginx-deployment.yaml` 连续执行十遍，只要目标状态没有变化，API Server 都会平静地接受这次声明，不会像 `kubectl create` 那样报出 `AlreadyExists` 错误，这也正是 CI/CD 流水线能够反复重入执行的前提条件。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph IMP["kubectl replace（命令式 PUT 全量替换）"]
        direction TB
        R1["客户端读取线上对象<br/>replicas=6（HPA 修改）"] --> R2["本地 YAML<br/>replicas=2, image=1.27"]
        R2 -->|"HTTP PUT 全量覆盖"| R3["结果：image 更新为 1.27<br/>HPA 的 replicas=6 被静默抹回 2"]
    end

    subgraph DEC["kubectl apply（声明式 PATCH 局部合并）"]
        direction TB
        A1["线上对象<br/>replicas=6（HPA 拥有）<br/>sidecar=envoy（Webhook 注入）"] --> A2["仅提交变更补丁<br/>image=1.27"]
        A2 -->|"HTTP PATCH 合并"| A3["结果：image 更新为 1.27<br/>replicas=6 与 sidecar 完整保留"]
    end

    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef good fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef mid fill:#44475a,stroke:#8be9fd,color:#f8f8f2

    class R1,R2,A1,A2 mid
    class R3 bad
    class A3 good
```

图 1 `kubectl replace` 全量覆盖与 `kubectl apply` 局部合并的多写端行为对比

如上图所示，`kubectl replace` 的执行过程，是用本地 YAML 里的新对象一巴掌覆盖掉服务端原有的对象；而 `kubectl apply` 的执行过程，则是往原有 API 对象上递交一份精确的增量补丁。

**命令式接口只能单写端独占对象，声明式 API 允许多个写端并发 PATCH 同一对象并合并。**

至于大家平时常用的 `kubectl set image` 和 `kubectl edit`，它们在底层同样也是向 `kube-apiserver` 发送 `PATCH` 请求来局部修改已有对象，而不是用新文件整体替换旧对象。不过，只知道发 `PATCH` 还远远不够，真正决定多写端能不能和平共处的，是 `PATCH` 内部到底怎么合并数据。

## 多写端协作与 Strategic Merge Patch：以 Sidecar 注入为例

听到「多个写端同时修改一个对象」时，你可能会觉得这只是某种理论上的优雅。不过，只要把视线放到真实运行的 Kubernetes 集群里，你就会立刻发现，一个普通的业务 Pod 从提交到运行，几乎从来不是由单一客户端独力完成的。

举个最典型的例子。现在你的应用研发团队只需要提交一份极其干净的业务 Pod YAML，里面只包含一个普通的业务容器 `order-app`：

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: order-service
  labels:
    app: order-service
spec:
  containers:
  - name: order-app
    image: myrepo/order-service:v3.1
    ports:
    - containerPort: 8080
```

然而当这个 Pod 真正跑进开启了 Istio 服务网格的命名空间里时，你再执行 `kubectl get pod order-service -o yaml`，却会发现它的 `spec.initContainers`（或早期版本的 `spec.containers`）里凭空多出了一只 `istio-proxy` Sidecar 容器，连带着 `spec.volumes` 里也多了几块证书和配置卷挂载，就像我们在 [[云原生/Kubernetes核心原理与架构/03 为什么我们需要 Pod——从进程组、Infra 容器到原生 Sidecar 设计模式|03 为什么我们需要 Pod]] 里拆解过的那样。

这只 `istio-proxy` 容器是怎么做到让业务团队「完全无感」地塞进同一个 Pod 里的呢？

其实，在 Kubernetes 早期的演进史上（2017 年至 2018 年的 v1.7 至 v1.13 期间），社区曾经设计过一种名叫 Initializer 的异步初始化机制。当时只要创建了 `InitializerConfiguration`，所有新建 Pod 都会自动在 `metadata.initializers.pending` 列表里挂上一条待办标记；接着，Istio 跑在集群里的外部自定义控制器会不断 Watch 这些带有待办标记的 Pod，从 ConfigMap 读出 Envoy 容器与卷定义，调用 `strategicpatch.CreateTwoWayMergePatch` 生成补丁发起 `PATCH` 请求，把 Sidecar 合并进 `spec` 后再亲手清掉 `pending` 标志。

不过，这种靠外部控制器异步轮询再打补丁的方式，不仅让新创建的 Pod 在初始化完成前一直处于未就绪的悬停状态，还极易因为某个控制器代码忘了清除 `pending` 标记导致 Pod 永远无法被调度器看见，甚至在初始化期间与用户后续修改发生竞争。因此，Kubernetes 很快废弃了 Initializer，并在 v1.9 以后全面转向了更加直接的同步机制——这就是今天生产环境里绝对主流的动态准入控制（Dynamic Admission Control，即 Mutating Admission Webhook）。关于准入链路的完整安全防线，我们会在 [[云原生/Kubernetes核心原理与架构/06 API Server 安全与准入防线——认证、RBAC 授权、Webhook 与 CEL 策略|06 API Server 安全与准入防线]] 中详细剖析。

在现代集群中，当业务团队提交上面那份只有 `order-app` 的 Pod 时，`kube-apiserver` 会在把它写入 etcd 之前，同步把请求对象发给 Istio 的 Mutating Webhook；这个 Webhook 会根据业务镜像和网格注解规则，算出一组增量修改指令放进 `AdmissionResponse` 的 `patch` 字段里传回给 API Server，由 API Server 在持久化之前当场把 `istio-proxy` 容器和共享卷合并进原先的 Pod 对象中。

而且不仅在创建那一瞬间存在多方协作，在对象漫长的生命周期里，盯着同一个对象的写端往往有好几家：GitOps 流水线通过 `apply` 维护着核心镜像和环境变量，HPA 控制器动态调整 `spec.replicas`，调度器往 Pod 写入 `spec.nodeName`，节点上的 `kubelet` 持续刷新 `status`，各种安全巡检或配置管理控制器还会往 `metadata.labels` 和 `metadata.annotations` 里写入治理标记，甚至外部密钥同步控制器会往同一个容器里追加挂载凭证卷。

这就立刻引出了一个非常棘手的底层技术问题：当服务端或客户端拿着两份带有嵌套列表（List）的 JSON 数据做 `PATCH` 合并时，到底该怎么合并才不会把别人的容器覆盖掉？

要看清这里的门道，我们必须先看一眼在 Kubernetes 出现之前，HTTP 世界里原本存在的两种标准 JSON 补丁协议：IETF RFC 6902 定义的 JSON Patch 和 RFC 7396 定义的 JSON Merge Patch。

先看第一种，JSON Patch（`Content-Type: application/json-patch+json`）。它由一组精确的操作指令数组构成，每一个元素都要写明 `op`（如 `add`、`remove`、`replace`）、`path`（JSON Pointer 路径）和 `value`。比如 Mutating Webhook 在准入阶段拦截单次创建请求时，就经常返回下面这样一段 JSON Patch：

```json
[
  {
    "op": "add",
    "path": "/spec/containers/-",
    "value": { "name": "istio-proxy", "image": "docker.io/istio/proxyv2:1.24.0" }
  },
  {
    "op": "replace",
    "path": "/spec/containers/0/image",
    "value": "myrepo/order-service:v3.2"
  }
]
```

可以看到，JSON Patch 非常精确，甚至能用 `/-` 往数组末尾追加元素。但它有一个致命的短板：当需要修改或删除数组里的已有元素时，JSON Pointer 只能依赖死板的数字下标（例如上面第二条里的 `/spec/containers/0/image`）。假如在并发场景下，另一个写端恰好在你之前往数组头部插进了一个新容器，你的下标 `0` 就会张冠李戴改到别人的容器上，因此 JSON Patch 根本没法用来直接合并两份声明式 YAML 模板。

再看第二种，RFC 7396 定义的 JSON Merge Patch（`Content-Type: application/merge-patch+json`）。它非常符合人类直觉：你不需要写路径指令，只需要直接提交一份残缺的 JSON 片段，想改哪个键就写哪个键，想删哪个键就把值写成 `null`，服务端会自动按字典键递归合并。

听起来似乎完美契合了 `kubectl apply` 的需求，对吧？**在 RFC 7396 标准里，遇到 JSON 数组只能整体替换，无法合并内部元素。**

举个例子就能看明白。在刚才那个 Pod 里，`spec.containers` 在序列化成 JSON 后就是一个标准数组。假设此时有一个组件试图用 RFC 7396 JSON Merge Patch 往 `order-service` 里追加一只日志收集 Sidecar：

```json
{
  "spec": {
    "containers": [
      { "name": "fluentbit-sidecar", "image": "fluent/fluent-bit:3.1" }
    ]
  }
}
```

按照 RFC 7396 协议的铁律，服务端在看到 `"containers": [...]` 这个数组时，会毫不犹豫地用补丁里这个长度为 1 的新数组，把线上原有的 `[order-app, istio-proxy]` 数组整个替掉，业务主容器和网格代理在一秒之内蒸发殆尽。

为了填平标准 JSON Merge Patch 在数组合并上的这个大坑，Kubernetes 团队在 `k8s.io/apimachinery/pkg/util/strategicpatch` 包里专门发明了第三种补丁协议，也就是我们在操作内置资源时最核心的武器——策略合并补丁（Strategic Merge Patch，简称 SMP，对应 `Content-Type: application/strategic-merge-patch+json`）。

SMP 的设计思路既务实又聪明：既然光看 JSON 语法，谁也分不清一个数组到底是「必须整体替换的普通参数表（比如容器的 `args` 启动参数，打乱或合并单个参数毫无意义）」，还是「逻辑上其实是一张以名称为主键的字典（比如 `containers` 列表或 `volumes` 列表）」，那干脆就在 Kubernetes 的 Go 语言 API 结构体定义上，通过结构化标签显式声明每个列表字段的合并策略与合并主键。

我们直接翻开 Kubernetes 源码 `staging/src/k8s.io/api/core/v1/types.go` 里对 `PodSpec` 的定义，一眼就能看清它的实现机制：

```go
type PodSpec struct {
    // +patchMergeKey=name
    // +patchStrategy=merge
    Volumes []Volume `json:"volumes,omitempty" patchStrategy:"merge" patchMergeKey:"name"`

    // +patchMergeKey=name
    // +patchStrategy=merge,retainKeys
    InitContainers []Container `json:"initContainers,omitempty" patchStrategy:"merge" patchMergeKey:"name"`

    // +patchMergeKey=name
    // +patchStrategy=merge,retainKeys
    Containers []Container `json:"containers,omitempty" patchStrategy:"merge" patchMergeKey:"name"`

    // +patchStrategy=merge
    Tolerations []Toleration `json:"tolerations,omitempty" patchStrategy:"merge"`
}
```

请重点看清 `Containers` 和 `Volumes` 字段上的 Go struct tag：`patchStrategy:"merge"` 与 `patchMergeKey:"name"`。正是这两个标记，赋予了 SMP 引擎一双能够看懂数组主键的「透视眼」。此外你还会注意到 `Containers` 后面跟着一个 `retainKeys` 策略，它专门用来解决结构体互斥字段的合并冲突：比如一个 Volume 原本用的是 `emptyDir`，后来你把它改成了 `configMap` 并带上 `"$retainKeys"`，引擎就会只保留新补丁里出现的那个卷类型字段而清掉旧的 `emptyDir`，防止两个互斥字段同时存在导致对象校验失败；而像容器内部的 `volumeMounts`，它的 `patchMergeKey` 则是 `mountPath`，因为同一个容器里绝对不允许两个卷挂载到同一条目录路径。

当 API Server 收到一份 `application/strategic-merge-patch+json` 补丁时，它会通过反射查表发现：`PodSpec.Containers` 是一个声明了 `merge` 策略的列表，并且它的合并主键（Merge Key）是每个元素里的 `name` 字段。于是，SMP 引擎不再把 `containers` 当成整体覆盖的黑盒数组，而是像合并字典一样，把线上原有的 `order-app`、`istio-proxy` 与补丁里传来的新条目按 `name` 做键值匹配。

不仅如此，为了在不破坏 JSON 数组格式的前提下支持精确删除和顺序控制，SMP 还定义了一组以 `$` 开头的特殊指令键：除了用 `$patch: delete` 精确摘除列表里的某一个命名条目、用 `$patch: replace` 声明整体替换整个列表之外，当多个写端各自往列表里插入元素时，客户端还可以附带 `$setElementOrder/containers` 列表来显式指定容器排列顺序，确保容器数组在多次合并之后依然维持稳定有序、不会触发控制器无谓的模板哈希抖动。你可以直接在终端里用下面这条命令体验 SMP 的精准手术刀能力：

```bash
$ kubectl patch pod order-service --type=strategic -p '{
  "spec": {
    "containers": [
      { "name": "order-app", "image": "myrepo/order-service:v3.2" },
      { "name": "fluentbit-sidecar", "image": "fluent/fluent-bit:3.1" },
      { "name": "debug-helper", "$patch": "delete" }
    ]
  }
}'
pod/order-service patched
```

执行完这条 `kubectl patch --type=strategic` 命令后，API Server 会按 `name` 主键在现有容器列表中逐一匹配：对于同名且已存在的 `order-app`，只把它的 `image` 原地升级到 `v3.2`（同时保留它原有的 `ports`、`resources` 等未提及字段）；对于补丁里新出现的 `fluentbit-sidecar`，无损追加进列表；对于带着 `"$patch": "delete"` 的 `debug-helper`，精确从列表里摘掉；而对于同样存在但本次补丁根本没有提到的 `istio-proxy` 容器，则丝毫不动。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    OLD["线上 Pod 对象<br/>containers: [order-app:v3.1, istio-proxy, debug-helper]"] --> SMP["Strategic Merge Patch 引擎<br/>读取 struct tag: patchMergeKey=name"]
    PATCH["SMP 补丁载荷<br/>order-app -> v3.2<br/>fluentbit-sidecar -> 新增<br/>debug-helper -> $patch: delete"] --> SMP
    SMP -->|"同名保留并递归合并"| C1["order-app:v3.2"]
    SMP -->|"新主键追加"| C2["fluentbit-sidecar"]
    SMP -->|"未提及主键保持原样"| C3["istio-proxy"]
    SMP -->|"命中 $patch: delete"| C4["debug-helper（精确移除）"]
    C1 --> NEW["合并后新 Pod 对象"]
    C2 --> NEW
    C3 --> NEW

    classDef in fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef engine fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef out fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef del fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class OLD,PATCH in
    class SMP engine
    class C1,C2,C3,NEW out
    class C4 del
```

图 2 Strategic Merge Patch 基于 `patchMergeKey` 合并与删除列表元素的计算过程

从上图中不难看出，Kubernetes 之所以费心自造一套 Strategic Merge Patch，核心目的就是为了让互不干涉的多方写端，能够在不知道彼此完整 YAML 的前提下，对同一个资源对象的不同子字段、乃至同一个数组里的不同命名条目安全地进行增量协作。

在这里还有一个经常被混淆的细节：既然 Strategic Merge Patch 这么强大，为什么像 Istio 的 Mutating Admission Webhook 在往 Pod 里注入 Sidecar 容器时，往 `kube-apiserver` 返回的却还是最基础的 JSON Patch（`patchType: JSONPatch`）呢？原因其实非常简单。Mutating Webhook 拦截的是**单次请求尚未落进 etcd 之前的内存对象快照**，在这个隔离的准入阶段，API Server 会按固定顺序逐个调用各个 Webhook（若多个 Webhook 互相依赖，还可配置 `reinvocationPolicy: IfNeeded` 触发重入），此时不存在多个远端客户端基于旧版本并发修改的问题，Webhook 只需要对着自己刚刚拿到的那份 `AdmissionRequest.Object` 数组索引直接说出「在 `/spec/containers/-` 末尾加一个容器」就足够精确、高效，而且完全不依赖结构体反射标签。把这三种补丁协议放在一起对照，各自的适用边界就更加清晰了：

| 补丁协议 | `Content-Type` | 数组合并方式 | 适用对象范围 | 典型调用方 |
| :--- | :--- | :--- | :--- | :--- |
| JSON Patch（RFC 6902） | `application/json-patch+json` | 按精确下标或 `/-` 追加指令操作 | 内置资源与 CRD 通用 | Mutating Webhook 注入、单次精确指令修改 |
| JSON Merge Patch（RFC 7396） | `application/merge-patch+json` | 遇到数组只能整组覆盖替换 | 内置资源与 CRD 通用 | 仅改标量或字典键的简单补丁 |
| Strategic Merge Patch（SMP） | `application/strategic-merge-patch+json` | 依据 Go tag `patchMergeKey` 按主键合并 | 仅限编译期内置资源（不支持 CRD） | 传统 `kubectl apply`、内置资源局部更新 |

## Client-Side Apply 的三路合并与结构性天花板

搞明白了 `PATCH` 和 SMP 的机制之后，一个更深一层的疑问马上就会冒出来：在日常使用里，我们的本地 YAML 文件从来不写什么 `"$patch": "delete"`，平时要删掉某个环境变量、端口或者注解，往往都是直接用编辑器把那几行字删掉，再敲一遍 `kubectl apply -f`。

那么，当你从本地 YAML 里删掉了一个字段时，`kubectl apply` 到底是怎么区分「这是你刚刚主动删掉的字段」和「这是集群里别的控制器或服务端默认补上的字段」呢？

让我们把这个问题放进一个具体场景里推演一遍。假设你昨天用 `kubectl apply` 创建了一个 `Service` 对象，当时你在 YAML 里只写了 `type: ClusterIP`、端口 `80` 和两个注解 `owner: team-a`、`tier: core`，根本没有写 `spec.clusterIP`。提交给集群后，API Server 自动为它分配了 `spec.clusterIP: 10.96.42.18`；与此同时，云厂商的负载均衡控制器又往它的 `metadata.annotations` 里写进了一行 `cloud.provider/lb-id: lb-9921`。

今天，你打开本地的 `service.yaml`，把 `tier: core` 这行注解删掉了，然后再次执行 `kubectl apply -f service.yaml`。

如果 `kubectl` 客户端此刻只拿着「你本地的新 YAML」和「线上 `GET` 回来的实时对象」做对比，它看到的结果将是：线上对象比本地 YAML 多出了 `tier: core`、`cloud.provider/lb-id: lb-9921` 和 `spec.clusterIP: 10.96.42.18` 三个字段。如果不借助额外信息，`kubectl` 要么全删（结果直接把服务端分配的 `clusterIP` 和云厂商写的 `lb-id` 抹掉，甚至因为 `clusterIP` 不可变而直接报错），要么全留（结果你明明从 YAML 里删掉了 `tier: core`，它却永远赖在线上删不掉）。

为了在纯客户端侧解开这道难题，Kubernetes 早期引入 `kubectl apply` 时采用了一套完全由客户端负责算账的方案——客户端应用（Client-Side Apply，简称 CSA）。

CSA 的思路非常直白：既然客户端记不住自己上次提交了什么，那就在每次 `kubectl apply` 的时候，顺手把用户这一次提交的本地完整配置序列化成一段 JSON 字符串，偷偷塞进这个 API 对象自己的 `metadata.annotations` 里存起来，注解的名字就是大名鼎鼎的 `kubectl.kubernetes.io/last-applied-configuration`。

你可以随时在一个用传统 `kubectl apply` 维护的资源上运行下面这条命令，亲眼看一看这条注解里究竟藏了些什么：

```bash
$ kubectl get deployment nginx-deployment -o jsonpath='{.metadata.annotations.kubectl\.kubernetes\.io/last-applied-configuration}' | jq .
{
  "apiVersion": "apps/v1",
  "kind": "Deployment",
  "metadata": { "annotations": {}, "name": "nginx-deployment", "namespace": "default" },
  "spec": {
    "replicas": 2,
    "selector": { "matchLabels": { "app": "nginx" } },
    "template": {
      "metadata": { "labels": { "app": "nginx" } },
      "spec": { "containers": [{ "image": "nginx:1.27", "name": "nginx", "ports": [{ "containerPort": 80 }] }] }
    }
  }
}
```

可以看到，这条注解完完整整地保留了「上一次用户本地 YAML 的快照」。于是，下一次你再执行 `kubectl apply` 时，`kubectl` 就会先发一次 `GET` 请求从服务端拉回当前实时对象，连同注解里的历史快照和手头的本地新文件一起凑齐三份数据，在客户端内存里跑一遍标准的三路合并（Three-Way Merge）算法：

```go
// Client-Side Apply 客户端三路合并的核心推导伪代码
func computeThreeWayMergePatch(originalLastApplied, modifiedLocal, currentLive []byte) []byte {
    // 1. 对比 Original 与 Modified：找出上次有、这次没了的字段，生成删除标记（null 或 $patch: delete）
    deletions := diffDeletedFields(originalLastApplied, modifiedLocal)

    // 2. 对比 Original 与 Modified：找出这次新增或修改的字段，取 Modified 中的新值
    additionsOrUpdates := diffChangedFields(originalLastApplied, modifiedLocal)

    // 3. 结合 Current（包含 clusterIP、Sidecar、默认字段等），生成最终发往 API Server 的 SMP 补丁
    //    只存在于 Current 但不存在于 Original 的字段不会被列入 deletions，因此原样保留
    patchBytes := strategicpatch.CreateThreeWayMergePatch(
        originalLastApplied, modifiedLocal, currentLive, schemaLookup, overwrite,
    )
    return patchBytes
}
```

沿着上面这段伪代码的逻辑往下走一遍，刚才那个让人头疼的 `Service` 删字段场景立刻迎刃而解：`tier: core` 出现在 `Original` 里却从 `Modified` 里消失了，所以 `CreateThreeWayMergePatch` 会把它写进删除补丁；而 `spec.clusterIP` 和 `cloud.provider/lb-id` 从未出现在 `Original` 里，客户端就知道它们不是自己当年声明的字段，于是生成补丁时完全绕开它们，让线上状态稳稳保留下来。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    IN["三路输入对比：<br/>Original(last-applied) vs Modified(本地新 YAML) vs Current(线上实时对象)"] --> Q1{"字段在 Original 中存在，<br/>但在 Modified 中消失了？"}
    Q1 -->|"是"| DEL["判定：用户主动删除<br/>在 Patch 中生成 null 或 $patch: delete"]
    Q1 -->|"否"| Q2{"字段在 Modified 中<br/>新增或值发生了改变？"}
    Q2 -->|"是"| UPD["判定：用户新增或更新<br/>在 Patch 中写入 Modified 的新值"]
    Q2 -->|"否（仅在 Current 存在）"| KEEP["判定：由服务端或其他写端设置<br/>Patch 不碰该字段，原样保留线上值"]

    classDef in fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef q fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef act fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef del fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class IN in
    class Q1,Q2 q
    class UPD,KEEP act
    class DEL del
```

图 3 Client-Side Apply 基于 `last-applied-configuration` 注解的三路合并判定逻辑

如上图所示，凭借着 `last-applied-configuration` 这张客户端私藏的「旧照」，Client-Side Apply 在 Kubernetes 诞生的头五六年里撑起了绝大多数日常部署场景。不过，随着生产集群规模膨胀、GitOps 普及以及 CRD 生态全面爆发，把三路合并逻辑和历史状态快照塞在客户端身上的四大结构性缺陷，开始在线上环境接连暴露出来。

第一大缺陷，是大对象与 `256 KiB` 注解体积上限之间的迎头相撞。

由于 `last-applied-configuration` 把整份本地配置一字不差地作为 JSON 字符串塞进了 `metadata.annotations` 里，等于让每个对象无端背上了双份体积的包袱。更致命的是，在 Kubernetes 源码 `k8s.io/apimachinery/pkg/api/validation` 的 `ValidateAnnotationsSize` 校验函数里，系统规定**单个对象所有 `annotations` 的总字节数绝对不能超过 `262144` 字节（`256 KiB`）**，而 etcd 单次写入请求的总上限也只有 `1.5 MiB`。当平台团队通过 Helm 安装包含庞大 OpenAPI Schema 的监控或网格 CRD 时，稍微超过 250 KB 的配置经过 `kubectl apply` 序列化转义塞进注解，一瞬间就会顶穿 `256 KiB` 红线，直接在终端里炸出一行报错：

```text
The CustomResourceDefinition "prometheuses.monitoring.coreos.com" is invalid: metadata.annotations: Too long: may not be more than 262144 bytes
```

遇到这个报错，工程师当年往往被迫放弃 `kubectl apply`，临时改用 `kubectl create` 或 `kubectl replace` 来绕过注解上限，可这么一绕，后续的声明式升级与字段删除追踪能力也就跟着一并丧失了。

第二大缺陷，是多客户端并发修改下的覆盖拉锯战与快照污染。

Client-Side Apply 虽然通过三路对比保护了「从未在 `Original` 里出现过的第三方字段」，但它完全无法表达「某个原本在 `Original` 里的字段，现在到底归谁管」。举个真实集群里高频发生的拉锯战：运维团队在 Git 仓库的 Deployment YAML 里写死了 `spec.replicas: 2`，上线后 HPA 控制器接管了自动扩缩容，把线上副本数调到了 `12`；随后只要有另一套发布脚本或者用户重新渲染了模板、或者有人在紧急排障时执行了一次 `kubectl replace` 顺手把 `last-applied-configuration` 注解抹掉或覆盖成新版本，那么在下一次 `kubectl apply` 执行时，由于本地 YAML 里依然写着 `replicas: 2`（或者新渲染的快照被当成用户新意），HPA 辛辛苦苦扩出来的 `12` 个副本就会被静默压回 `2`，紧接着 HPA 又在下一个协调周期里把它拉回 `12`，两边陷入反复横跳，而 API Server 全程既没有任何冲突提示，也记录不下是谁覆盖了谁。同样地，当有人在紧急排障时用 `kubectl edit` 临时往 Pod 模板里删掉一个环境变量、或者用 `kubectl patch` 调整某个参数后，由于 `kubectl edit` 与 `kubectl patch` 都不会同步改写 `last-applied-configuration` 注解，导致注解里的「历史快照」跟线上实际配置彻底脱节，下一次 CI 跑 `kubectl apply` 时就会误判删除集合或者反向把线上修复覆盖回去。更棘手的是当团队尝试使用 `kubectl apply --prune` 自动清理从 Git 目录里删掉的废弃 YAML 文件时，CSA 只能靠客户端自己拼装标签选择器去扫描整个命名空间里所有带注解的同类型对象，稍有标签范围写偏就可能误删其他团队的资源，这一痛点直到近年社区推出基于父对象或清单追踪的 `ApplySet`（KEP-3659）才逐步得到治理。

第三大缺陷，也是非常隐蔽的一颗暗雷：**自定义资源（CRD）在 CSA 下无法享受 SMP，列表修改会退化成整体覆盖。**

原因我们前面已经点破了：Strategic Merge Patch 之所以能按 `name` 精确合并 `containers` 列表，靠的是事先写死并编译进 Kubernetes 和 `kubectl` 二进制里的 Go struct tag（`patchMergeKey=name`）。而 CRD 是用户在集群运行期通过 YAML 动态注册的新资源类型，`kubectl` 的编译期代码里根本不存在这个 CRD 的 Go 结构体，也不知道它里面哪个列表字段该按哪个键合并。结果就是，`kubectl apply` 面对 CRD 时找不到 SMP 策略，只能默默退化成最原始的 RFC 7396 JSON Merge Patch——比如你定义了一个数据库 CRD，里面有个 `spec.users: [{name: alice, role: admin}]` 的用户列表，一旦平台控制器往里面追加了一个只读账号 `bob`，而开发团队下一次修改 `alice` 的密码后跑一遍 `kubectl apply`，发出的补丁就会把整个 `spec.users` 数组整体替换掉，平台追加的 `bob` 账号当场被静默抹除。

第四大缺陷，是合并逻辑留在客户端导致的跨语言生态割裂。

既然三路合并引擎是写在 Go 语言实现的 `kubectl` 里的，那么其他团队用 Python、Java 或 Rust 编写的运维平台、CI 工具如果想实现同等标准的 `apply`，就只能自己照着 `apimachinery` 的源码把几千行复杂的合并、校验、删除推导逻辑重新翻译实现一遍。只要各家客户端的实现稍微有一点边界偏差，线上同一份资源的注解和字段就会互相踩踏。

**只要合并计算留在客户端手里，声明式 API 就无法解决多端冲突与 CRD 列表合并问题。**

## Server-Side Apply：服务端字段级所有权与冲突治理

为了把声明式 API 真正做扎实，Kubernetes 社区从 v1.14 开始实验、v1.18 进入 Beta、并最终在 v1.22 正式 GA 转正，推出了一套把合并逻辑彻底收归 `kube-apiserver` 的全新架构——服务端应用（Server-Side Apply，简称 SSA）。

**Server-Side Apply 的核心思想，是服务端统一合并并为每个字段登记所有者。**

改用 SSA 之后，客户端的工作流一下子变得极其轻量：客户端不再需要先 `GET` 整个线上对象、不再需要读写冗长的 `last-applied-configuration` 注解、更不需要在本地计算任何三路 Diff。客户端只需要直接把自己「意图管理的这部分完整配置（Intent）」打包成 YAML，通过一种全新的专属 HTTP `PATCH` 请求类型直接发给 `kube-apiserver` 即可：

```http
PATCH /apis/apps/v1/namespaces/default/deployments/nginx-deployment?fieldManager=platform-ci HTTP/1.1
Content-Type: application/apply-patch+yaml
```

在 `kubectl` 命令行里使用 SSA，只需要加上 `--server-side` 参数，并用 `--field-manager` 标明当前操作者的名字（不显式指定时默认是 `kubectl`）：

```bash
$ kubectl apply --server-side --field-manager=platform-ci -f nginx-deployment.yaml
deployment.apps/nginx-deployment serverside-applied
```

> [!note] 提示：为什么至今仍需显式传入 `--server-side`
> 尽管 Server-Side Apply 早在 Kubernetes v1.22 就已经成为稳定 GA 特性，但为了防止贸然改变全球存量脚本和 CI 流水线在多端冲突处理上的兼容行为，`kubectl apply` 命令在默认不加参数时至今依然运行在传统的 Client-Side Apply 模式下。因此在生产 GitOps 工具（如 ArgoCD、Flux）或自研控制器中启用 SSA 时，必须显式加上 `--server-side`（或在 `controller-runtime` 里使用 `client.Apply` 并指定 `FieldOwner`）。

执行完这条命令之后，真正的核心机制才刚刚露面。只要你在查询命令里加上 `--show-managed-fields` 参数（注意 `kubectl get -o yaml` 为了页面整洁默认屏蔽了这一段，但它真真切切地保存在 etcd 里），就能看到 API Server 在 `metadata` 下自动生成了一本结构化的「字段所有权账本」，名叫 `metadata.managedFields`：

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: nginx-deployment
  namespace: default
  managedFields:
  - apiVersion: apps/v1
    fieldsType: FieldsV1
    fieldsV1:
      f:spec:
        f:replicas: {}
        f:selector: {}
        f:template:
          f:metadata:
            f:labels:
              .: {}
              f:app: {}
          f:spec:
            f:containers:
              k:{"name":"nginx"}:
                .: {}
                f:image: {}
                f:name: {}
                f:ports:
                  k:{"containerPort":80,"protocol":"TCP"}:
                    .: {}
                    f:containerPort: {}
                    f:protocol: {}
    manager: platform-ci
    operation: Apply
    time: "2026-12-16T10:15:00Z"
  - apiVersion: apps/v1
    fieldsType: FieldsV1
    fieldsV1:
      f:status:
        f:observedGeneration: {}
        f:readyReplicas: {}
        f:replicas: {}
    manager: kube-controller-manager
    operation: Update
    subresource: status
    time: "2026-12-16T10:15:03Z"
```

初看上面这段 `fieldsV1` 编码可能会觉得有些抽象，其实它是 `sigs.k8s.io/structured-merge-diff` 库设计的一套极其严谨的路径树语法，你只需要记住四个前缀符号就能读懂任何一条所有权记录：

- `f:<fieldName>` 表示结构体或普通字典里的一个具体字段名，例如 `f:spec`、`f:replicas`、`f:image`；
- `k:<jsonKey>` 表示一个按主键关联的列表（Map-type List）里的某一项，比如 `k:{"name":"nginx"}` 精确锁定了名为 `nginx` 的容器，而 `k:{"containerPort":80,"protocol":"TCP"}` 甚至通过复合主键精确锁定了 `80/TCP` 这个端口条目；
- `v:<jsonValue>` 表示一个集合列表（Set-type List，例如 `finalizers`）里的某个标量元素值；
- `.: {}` 表示该嵌套字典或列表元素对象本身的所有权归当前 manager，一旦下一次该 manager 提交的清单里撤掉了这个条目且下面没有其他归属者，服务端就会顺着这个标记把它从对象里干净删除。

有了这张精确到每一个叶子字段和列表主键的「房产证账本」，Server-Side Apply 究竟是如何精准判断删改权限与解决冲突的呢？

**两条所有权铁律：`Apply` 管理者之间相互排他，`Update` 管理者会在后续 Apply 时触发冲突。**

我们接着上面的例子，走一遍三个不同角色协作修改同一个 Deployment 的完整时序，看看这两条规则是怎么落地的。

首先，另一个平台安全控制器使用 SSA（`--field-manager=sec-labeler`）只提交了一份极简的局部清单，准备给这个 Deployment 顶层打上一个合规标签 `compliance: pci-dss`：

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: nginx-deployment
  labels:
    compliance: pci-dss
```

`kube-apiserver` 收到这份补丁后翻查 `managedFields`：它看到 `platform-ci` 名下只登记了 `spec` 下的几个字段（或者只管 `template.metadata.labels`），根本没有声明过顶层的 `metadata.labels.compliance`。于是 API Server 毫不犹豫地放行写入，并在 `managedFields` 里新增一条 `manager: sec-labeler, operation: Apply` 的条目，只记录 `f:metadata.f:labels.f:compliance: {}`。

接下来，哪怕 `platform-ci` 下一次再次提交完整的 `nginx-deployment.yaml`（它的文件里根本没有写 `compliance: pci-dss`），服务端在对比 `platform-ci` 历史拥有的字段集合与本次提交的字段集合时，发现 `compliance` 从来不属于 `platform-ci`，因此绝不会误删它；而假如 `platform-ci` 把自己原本拥有的 `spec.template.spec.containers[name=nginx].ports` 这一段从 YAML 里删掉了，服务端一核对 `platform-ci` 上一次拥有这个端口条目而这次没有了，就会当场帮它删得干干净净，连一颗多余的注解都不用存。

现在，假如有一位值班工程师在凌晨排查突发流量故障，在终端里顺手用自己的身份敲了一句带 `--server-side` 的命令，试图把副本数临时调高到 `6`：

```bash
$ kubectl apply --server-side --field-manager=oncall-alice -f - <<EOF
apiVersion: apps/v1
kind: Deployment
metadata:
  name: nginx-deployment
spec:
  replicas: 6
EOF
```

这一次，`kube-apiserver` 不会像老式 CSA 那样闷声把前面的修改踩平，而是立刻检查到 `.spec.replicas` 已经被另一位 `Apply` 管理者 `platform-ci` 登记在册，当场驳回请求并返回一个状态码为 `409 Conflict` 的清晰报错：

```text
error: Apply failed with 1 conflict: conflict with "platform-ci": .spec.replicas
Please review the fields above--they currently have other managers. Here
are the ways you can resolve this warning:
* If you intend to manage these fields, you can re-run the apply command with `--force-conflicts=true`.
* If you do not intend to manage these fields, you can remove them from your configuration.
```

看到这几行提示，任何一个工程师都能瞬间明白发生了什么、该怎么选。如果你确认要把这个字段彻底抢过来归自己管，就加上 `--force-conflicts=true` 重新执行，服务端会把 `.spec.replicas` 从 `platform-ci` 的 `fieldsV1` 树里剔除、划归到 `oncall-alice` 名下；而如果你意识到 `spec.replicas` 本该交给 GitOps 或 HPA 管，那最优雅的做法就是直接把自己配置里的 `replicas` 行删掉，甚至在正式提交前还能先执行一条服务端演练命令 `kubectl apply --server-side --dry-run=server` 或 `kubectl diff --server-side`，在不修改 etcd 的前提下提前暴露全部字段归属冲突。

至于像 HPA 控制器这种走 `/scale` 子资源、`operation: Update` 的传统写端，情况也很有意思。当 HPA 通过 `scale` 子资源把 `spec.replicas` 改成了 `8` 时，API Server 允许这次 `Update` 写入，并在 `managedFields` 里登记一条 `manager: kube-controller-manager, operation: Update, subresource: scale` 的记录。等到下一次 `platform-ci` 带着写死 `replicas: 2` 的文件跑回来 Apply 时，虽然 HPA 用的是 `Update`，但它依然触发了冲突检测，`platform-ci` 会立即收到一条 `conflict with "kube-controller-manager"` 的 `409` 拦截，从而迫使团队从根本上改正不良习惯——既然把扩缩容交给了 HPA，Git 模板里就应该彻底删掉 `replicas` 字段。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant CI as "GitOps CI<br/>(manager: platform-ci, Apply)"
    participant SEC as "安全控制器<br/>(manager: sec-labeler, Apply)"
    participant ONCALL as "值班工程师<br/>(manager: oncall-alice, Apply)"
    participant API as "kube-apiserver<br/>(managedFields 引擎)"
    participant ETCD as "etcd"

    CI->>API: "1. SSA PATCH (replicas=2, image=1.27)"
    API->>ETCD: "写入并登记 platform-ci 拥有 replicas 与 image"
    API-->>CI: "200 OK"

    SEC->>API: "2. SSA PATCH (metadata.labels.compliance=pci-dss)"
    API->>API: "字段不重叠，互不冲突"
    API->>ETCD: "追加 sec-labeler 所有权条目"
    API-->>SEC: "200 OK"

    ONCALL->>API: "3. SSA PATCH (replicas=6)"
    API->>API: "检测到 replicas 归 platform-ci 所有"
    API-->>ONCALL: "409 Conflict: conflict with platform-ci: .spec.replicas"

    ONCALL->>API: "4. SSA PATCH --force-conflicts (replicas=6)"
    API->>ETCD: "将 replicas 所有权划转给 oncall-alice 并更新为 6"
    API-->>ONCALL: "200 OK"
```

图 4 Server-Side Apply 基于 `managedFields` 的多写端协作时序与冲突拦截

顺带提一句从 CSA 平滑迁移到 SSA，以及多版本 API 共存和 Go 客户端编程里的三个高阶机制。第一，如果你接手了一个原本一直用老式 `kubectl apply` 管着的老对象，首次改用 `kubectl apply --server-side` 时，API Server 会先做一次兼容映射：把历史注解升级转化成一个标记为 `kubectl-client-side-apply`（`operation: Update`）的管理者记录，然后再执行字段合并；只要新旧字段值完全一致，第一次 SSA 甚至能做到静默接管而不报冲突，随后你可以放心地清理掉那条冗余的 `last-applied-configuration` 注解，避免白白占着 `256 KiB` 注解配额。第二，当多个写端分别用不同 API 版本操作同一个对象时（比如旧控制器用 `autoscaling/v1` 操作 HPA，新流水线用 `autoscaling/v2` 执行 SSA），由于 `managedFields` 的每一条记录都明确标出了该管理者当时使用的 `apiVersion`，`kube-apiserver` 内部会在计算冲突和合并之前，先把各方声明的字段路径通过版本转换器统一映射到内部视角，然后再按语义逐字段比对所有权，完全不需要所有客户端同步升级到同一套 API 版本才能协作。同样地，运行 `kubectl diff --server-side` 或 `kubectl apply --server-side --dry-run=server` 时，服务端会把整套所有权推导和准入校验完整跑一遍但不写入 etcd，是 CI 流水线提前预检冲突的利器。

第三点对于编写自定义控制器与 Operator 的工程师尤其重要：在 Go 语言里调用 SSA 时，千万不要直接拿标准的 `appsv1.Deployment` 结构体去序列化提交，因为标准 Go 结构体里大量字段（例如 `int32`、`bool` 或者嵌套值类型）带有零值，一旦序列化成 JSON，原本不想管的字段可能带着默认值 `0` 或 `false` 一并提交给服务端，从而错误地声明了这些字段的所有权并踩爆别人正在管理的值。为此，`client-go` 专门在 `k8s.io/client-go/applyconfigurations` 下为所有资源生成了全指针化的 Builder 类型（例如 `appsv1ac.Deployment("nginx-deployment", "default").WithSpec(...)`），控制器只往 Builder 里填自己真正想管理的字段，生成出来的 JSON 补丁就只有那几个明确设过值的字段，既不越权占位，也不会受 Go 零值污染。

此外，实际运维中还有两个关于「放弃所有权」的边界行为必须弄清：如果 `platform-ci` 原先在 `metadata.labels` 里独自管理着 `env: prod`，后来在本地 YAML 里删除了这一行并重新执行 `--server-side` Apply，因为没有任何其他 `Apply` 或 `Update` 管理者同时声明过 `env`，`kube-apiserver` 会立刻把这个标签从线上对象中删掉并从 `platform-ci` 的 `fieldsV1` 树里移除该条目；相反，假设之前另一个传统工具曾经通过 `Update` 操作写过 `env` 留下共管记录，那么当 `platform-ci` 撤回自己的声明时，服务端只会把 `env` 从 `platform-ci` 的账本里摘除、而把字段值安全地移交给剩下的共管者保留下来，确保多写端之间平滑交接。

在列表合并上，SSA 更是彻底终结了传统 CSA 对 CRD 束手无策的历史。SSA 不再依赖编译进二进制里的 Go struct tag，而是直接把合并契约写进了所有资源的 OpenAPI / Structural Schema 扩展属性中（CRD 作者只需在 Go 代码里标注 `+listType` 注释，即可由 `controller-gen` 生成标准 CRD Schema）：

```yaml
spec:
  containers:
    type: array
    x-kubernetes-list-type: map
    x-kubernetes-list-map-keys:
      - name
```

根据 Schema 的标记，SSA 把列表明确分成三类：`atomic`（默认策略，整个列表当成原子整体，任一元素改动都要接管整个列表）、`set`（无重复标量集合，按元素值去重合并，如 `finalizers`）、以及 `map`（按指定键做结构化合并，如 `containers` 按 `name` 键合并）。对于字典结构，还可以用 `+mapType=atomic` 或默认的 `granular` 来控制是按整个字典还是逐个键追踪所有权。

这里有一条无数 CRD 开发者容易掉进去的坑必须提前提醒你：如果你编写自己的 CRD 时，忘了在对象列表字段上添加 `+listType=map` 和 `+listMapKey=name`，那么 `controller-gen` 缺省生成的 Schema 就会按 `atomic` 处理。到了线上，哪怕你的多个控制器都已经切换到了最先进的 Server-Side Apply，只要它们各自试图往这个列表里追加一个条目，它们依然会围绕整个列表互相报 `409 Conflict`，甚至一旦加上 `--force-conflicts` 就会把对方添加的条目整段抹平。

不过，正如工程世界里没有免费的午餐一样，Server-Side Apply 也带来了自己特有的代价，那就是 `metadata.managedFields` 自身的存储开销与条目膨胀风险。

由于 `FieldsV1` 需要把每一层嵌套路径和主键展开成树形 JSON 结构，对于一个挂载了几百条路由规则的 `Ingress` 或大型 CRD 来说，`managedFields` 自身占用的字节数甚至可能比业务 `spec` 还要庞大，而 `kubectl get -o yaml` 默认不打印它只是显示层的隐藏，对象在 etcd 里的真实体积并没有减少哪怕一个字节。更需要警惕的是 `manager` 命名失控的问题：如果某个写得不够严谨的自动化脚本在每次运行时，都把当前时间戳或随机流水线 ID 拼进 `--field-manager`（例如 `--field-manager=ci-run-20261216-9482`），那么每次跑完都会在对象上新增一条永不消失的 manager 记录，几个月下来一个对象上就能挂上几百个僵尸管理者，最终生生把对象撑爆到 `1.5 MiB` 的 etcd 写入上限。

要知道，API Server 只有在某个管理者手里「不再拥有哪怕任何一个字段」时，才会把它的条目从 `managedFields` 里回收删掉。因此生产环境里使用 SSA 有一条铁律：**`--field-manager` 必须使用代表长期稳定组件的静态角色名称，绝不能携带动态流水线编号。**

为了方便你在不同场景下快速对比选择，我把 Kubernetes 从命令式操作到 Server-Side Apply 的四代演进整理成了下面这张对照表。

| 演进维度 | 命令式命令行（`create/set`） | 命令式配置（`create/replace`） | Client-Side Apply（CSA） | Server-Side Apply（SSA） |
| :--- | :--- | :--- | :--- | :--- |
| 底层 HTTP 动词 | `POST` / `PATCH` | `POST` / `PUT`（全量替换） | `PATCH`（SMP 或 Merge Patch） | `PATCH`（`application/apply-patch+yaml`） |
| 合并算账位置 | 服务端单点修改 | 无合并，整份强行覆盖 | 客户端读取三份文件计算合并 | 服务端 `kube-apiserver` 统一算账 |
| 历史状态载体 | 无 | 无 | `last-applied-configuration` 注解 | `metadata.managedFields`（`FieldsV1` 树） |
| 多写端并发冲突 | 直接修改，易引发覆盖 | `resourceVersion` 报错或抹除他人更改 | Last-Write-Wins，后写静默踩平前写 | 字段级排他检测，冲突返回 `409 Conflict` |
| 字段删除追踪 | 需显式命令移除 | 依赖本地文件全量覆盖 | 注解被覆盖后删除语义立刻失效 | 服务端按前次自管字段精确清理 |
| CRD 列表合并 | 不支持结构化合并 | 全量替换 | 退化为 RFC 7396 整表覆盖 | 依赖 Structural Schema `listType=map` 原生合并 |

## 从「意图即契约」看 Spec/Status 分离与协调边界

走完从 `kubectl replace` 到 Server-Side Apply 的全部技术细节之后，我们终于可以退后一步，把整套声明式 API 放回到 Kubernetes 最顶层的系统架构里，回答那个最本质的哲学问题：为什么 Kubernetes 几乎把所有重要 API 对象的核心内容，都硬生生劈成了 `spec` 和 `status` 两个部分？

初学 Kubernetes 时，很多人以为 `spec` 和 `status` 只是 YAML 文件里为了排版整洁分出来的两个段落。但事实上，这两个字段划分出的是整个云原生编排世界里最核心的一份分布式工程契约。

**声明式 API 的本质是「意图即契约」：`spec` 是用户期望契约，`status` 是系统汇报的现实快照。**

为了让人类用户和系统控制器在这份契约上做到「各写各的、互不踩脚」，Kubernetes 并没有指望大家靠自觉遵守，而是直接在 `kube-apiserver` 的 HTTP 路由层与存储策略层，把主资源与状态写入硬生生拆成了两条物理隔离的通道。

以 Deployment 为例，当你执行 `kubectl apply` 提交期望状态时，请求打向的是主资源路径 `/apis/apps/v1/namespaces/default/deployments/nginx-deployment`；而当 `kube-controller-manager` 里的 Deployment Controller 需要更新可用副本数时，它请求的是专属的子资源路径 `/apis/apps/v1/namespaces/default/deployments/nginx-deployment/status`。

这两条路径在 API Server 内部的策略逻辑（源码位于 `pkg/registry` 各资源对应的 `strategy.go`）里，执行着三条极其严格的隔离铁律：

第一，主资源写入路径在持久化前会主动丢弃或保留原有的 `status`（`PrepareForCreate` 时直接将用户传入的 `status` 清零，`PrepareForUpdate` 时用旧对象的 `status` 覆盖请求体里的 `status`）。这就意味着，哪怕你在创建 Pod 或 Deployment 的 YAML 里自己手写了一段 `status: {phase: Running, readyReplicas: 99}`，API Server 也会在写入 etcd 前把它直接擦除，彻底杜绝客户端伪造健康现状的可能。

第二，`/status` 子资源路径反向屏蔽了 `spec` 与绝大多数 `metadata`（只保留受控字段的变更）。哪怕某个控制器存在代码 Bug 误改了内存对象里的 `spec.replicas`，只要它调用的是 `/status` 子资源更新接口，API Server 就会原样忽略 `spec` 里的改动，绝不让系统汇报污染用户意图。

第三，`/status` 子资源拥有独立的 RBAC 权限位与更轻量的准入链路。高频运行的节点心跳和状态汇报无需穿过主资源路径上那些笨重的 Mutating Admission Webhook，否则只要集群里有一个 Webhook 稍有卡顿，全集群的 Pod 和节点状态上报就会瞬间集体拥堵。顺着同一个思路，Kubernetes 还专门切出了 `/scale` 子资源，让 HPA 控制器无需读取重写整个庞大的 Deployment，就能顺着一条极窄的通道安全调节副本数。

既然 `spec` 和 `status` 分别由用户和控制器异步写入，在真实集群排查故障时，一个绕不过去的现实问题马上就来了：假设你刚刚在 10 点 20 分用 SSA 把 Deployment 的镜像改成了 `v3`，紧接着执行 `kubectl get deployment`，看到 `status.readyReplicas` 依然显示着 `2`，你怎么判断这两个就绪的 Pod 究竟是已经按 `v3` 新规矩跑起来的实例，还是控制器刚刚崩溃重启、还没来得及处理这次变更的旧 `v2` 残留？

为了消除异步世界中「期望已更新、现实未追平」的状态歧义，Kubernetes 在所有标准资源和带状态的 CRD 上引入了一对黄金搭档：`metadata.generation` 与 `status.observedGeneration`。

让我们观察下面这段真实的 Deployment 对象片段：

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: nginx-deployment
  generation: 6
spec:
  replicas: 3
status:
  observedGeneration: 5
  replicas: 3
  readyReplicas: 3
  conditions:
  - type: Progressing
    status: "True"
    reason: NewReplicaSetCreated
    message: Created new replica set "nginx-deployment-7b9d"
    lastUpdateTime: "2026-12-16T10:20:05Z"
    lastTransitionTime: "2026-12-16T10:20:05Z"
```

把目光停在 `generation: 6` 和 `observedGeneration: 5` 这两行数字上。`metadata.generation` 是由 `kube-apiserver` 服务端维护的代数计数器，只有当对象携带的 `spec`（以及少数影响调度编排的特定元数据）发生实质变化时，它才会严格加一；无论控制器往 `/status` 里刷了多少次状态汇报，都不会让 `generation` 涨哪怕一丁点。而 `status.observedGeneration` 则是由控制器在每一次协调循环收尾、准备更新 `status` 时，把自己刚刚读到的那份 `metadata.generation` 值亲手填进去的。

因此，只要你看到 `observedGeneration < generation`，就能百分之百断定：新版的意图契约已经签字生效，但负责这一层的控制器还没有追上进度，或者正卡在协调队列和重试退避里；只有当 `observedGeneration == generation` 并且 `conditions` 里的就绪条件为 `"True"` 时，系统才算真正完成了这一代期望的收敛。顺便对照一个非常直观的级联观测规律：在一次滚动更新过程中，`Deployment` 的 `metadata.generation` 会因为你改了镜像而稳定停留在 `6`，但它的 `metadata.resourceVersion` 却会在接下来几十秒里连续跳变好几次，因为 Deployment Controller、ReplicaSet 状态更新和就绪条件变化会不断地通过 `/status` 子资源回写现状，这恰恰印证了 `generation` 锚定用户意图变动而 `resourceVersion` 锚定存储层每次写操作的本质区别。

不过并非所有 Kubernetes 对象都拥有 `status` 和 `observedGeneration`。像 `ConfigMap`、`Secret` 和 `Endpoints` 这类纯数据或事实载体，背后并没有一个专门的控制器去负责把某个期望状态收敛成现实状态，它们自身携带的 `data` 或地址列表就已经是最终事实本身，所以对象模型压根没有为它们设计 `status` 字段。如果在自研平台里确实需要追踪某个 `ConfigMap` 是否被外部 Agent 消化完毕，工程师往往只能退而求其次往 `annotations` 里写一个版本号标记，但这种做法既没有子资源通道隔离保护，也享受不到 `observedGeneration` 的并发保障。

顺便交待一处自己动手写自定义控制器时最容易引爆集群性能的细节，就在上面片段的 `conditions` 里：`lastTransitionTime` 记录的是某个条件状态（比如 `Ready` 从 `"False"` 变成 `"True"`）最后一次发生翻转的时间戳。**只要 `status` 布尔状态未翻转，控制器就绝不能每轮都刷新 `lastTransitionTime`。** 因为哪怕只改了一个时间戳字节，`kube-apiserver` 也会递增 `metadata.resourceVersion` 并向所有 Watch 这个资源的客户端广播一条 `MODIFIED` 事件，从而把控制器自己再次唤醒入队，把整个集群拖进毫无意义的无限自激循环里。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    USER["用户提交期望意图<br/>SSA PATCH spec (generation=6)"] --> API["kube-apiserver<br/>验证并写入 etcd"]
    API -->|"List-Watch 事件通知"| CTRL["控制器 Reconcile 循环<br/>比对 spec 与实际状态"]
    CTRL -->|"创建或调整下游资源"| WORK["ReplicaSet / Pod 状态变化"]
    WORK -->|"通过 /status 隔离通道回写"| STATUS["PATCH /status 子资源<br/>observedGeneration=6 + conditions"]
    STATUS -.->|"当 observedGeneration == generation<br/>且条件就绪"| DONE["意图与现实收敛一致"]

    classDef usr fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef ctrl fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class USER,API usr
    class CTRL,WORK,STATUS ctrl
    class DONE ok
```

图 5 Spec 与 Status 分离下以 `generation` 与 `observedGeneration` 校准收敛的声明式协调流程

如上图所示，通过 `spec` 与 `status` 的双向通道隔离，以及 `generation` 与 `observedGeneration` 的状态代数核验，Kubernetes 把「用户下发期望」和「系统收敛现实」彻底解耦成了两套各自独立容错的异步状态机。

我们在日常发布中经常执行的 `kubectl rollout status deployment/nginx-deployment` 命令，底层干的就是这件事：它会持续 Watch 该 Deployment 对象，先核对 `status.observedGeneration >= metadata.generation` 确保控制器确实已经读到了最新一次发版意图，再比对 `updatedReplicas`、`availableReplicas` 与 `conditions` 中 `Progressing` 的 `reason` 是否触及 `ProgressDeadlineExceeded`，直到所有代际指标全部对齐后才返回退出码 `0`。正是这组看似简单的状态代数，让异步编排系统重新具备了面向自动化流水线的可验证性。

不过，正如我们在 [[云原生/Kubernetes核心原理与架构/09 编排其实很简单——控制器模型、PodTemplate 与 Deployment 滚动更新机制|09 编排其实很简单]] 以及 [[云原生/平台工程与IaC/04 GitOps 与应用交付——Helm、Kustomize、ArgoCD 与漂移检测|GitOps 与应用交付]] 中还会反复印证的那样，选择这套声明式范式也意味着你必须接受它与生俱来的三大工程边界与代价：

- 第一，异步收敛的确定性延迟：`kubectl apply` 返回的成功只代表契约已经存进 etcd，不代表 Pod 已经开始服务流量。从 Deployment `generation` 递增，到 Deployment Controller 创建 ReplicaSet，再到 ReplicaSet Controller 创建 Pod、Scheduler 完成节点绑定、kubelet 拉起镜像通过探针并更新 EndpointSlice，这整条过程天然存在数秒到数十秒的传播延迟，对极低延迟的瞬时弹性扩容并不友好，架构上通常需要配合预留冗余副本或预热机制来缓冲。
- 第二，跨组件排障的认知切换：在命令式脚本里，哪一步失败了控制台当场就能抛出报错堆栈；而在声明式系统里，一个 Pod 半天没跑起来，错误现场可能分散在 `Deployment` 的 `conditions`、`ReplicaSet` 的事件、`Pod` 的调度事件乃至某个节点的 `kubelet` 日志里，排障必须顺着协调路径逐级反推 `observedGeneration`。
- 第三，没有跨对象的原子事务：Kubernetes 不会为「同时修改一个 ConfigMap 和一个 Deployment」提供分布式事务锁或两阶段提交。控制器永远只依靠 Level-triggered（电平触发）的幂等协调循环，一个对象接一个对象地消除差异，哪怕中间某个时刻因为节点重启或网络分区停在半途，系统也能够靠下一轮重新比对当前状态把现场拉回终态。

## 总结

在今天这篇文章中，我为你详细讲解了 Kubernetes 声明式 API 的真正含义，以及它从早期客户端三路合并演进到现代 Server-Side Apply 的完整底层原理。

回顾整条主线，我们首先打破了「写 YAML 就是声明式 API」的表面错觉，看清了 `kubectl create` 与 `kubectl replace` 本质上只是披着配置文件外衣的命令式 `PUT` 全量覆盖；而声明式 API 的核心起点，在于允许互不知晓的多个写端同时以 `PATCH` 局部合并的方式操作同一个 API 对象。接着，我们通过 Mutating Admission Webhook 自动注入 Sidecar 的场景，拆解了 Strategic Merge Patch 如何靠结构体 `patchMergeKey` 标签破解数组合并困局，也直面了早期 Client-Side Apply 依赖 `last-applied-configuration` 注解在 `256 KiB` 体积上限、多端拉锯覆盖以及 CRD 列表退化上的结构性天花板。

最终，正是 Server-Side Apply 把合并计算权与 `metadata.managedFields` 所有权账本彻底收归 `kube-apiserver`，用 `FieldsV1`、`Apply`/`Update` 排他共管规则、结构化 Schema `listType=map` 契约以及 `ApplyConfiguration` 指针构造器，真正让 GitOps 流水线、人类运维工程师与各类系统控制器得以在同一份对象上安全协作而不再互相踩踏；同时，`spec` 与 `status` 的物理通道隔离、`generation` 与 `observedGeneration` 的状态校准，则共同铸就了 Kubernetes 「意图即契约、面向终态持续协调」的基石，也清楚划定了声明式异步延迟、跨组件排障与无跨对象事务的适用边界。

在下一篇 [[云原生/Kubernetes核心原理与架构/05 API 对象模型与 API Server 请求管线——GVK、GVR 与从 HTTP 到存储的完整链路|05 API 对象模型与 API Server 请求管线]] 中，我们将直接掀开 `kube-apiserver` 的引擎盖，一起去看看全集群数百种资源究竟是如何靠统一的四段骨架与 GVK/GVR 坐标组织起来的，以及每一条 HTTP 请求是怎样穿过洋葱式 Handler Chain 和 APF 队列最终写入 etcd 的。

## 参考资料

1. Kubernetes Official Documentation, *Managing Kubernetes Objects Using Declarative Configuration*: https://kubernetes.io/docs/tasks/manage-kubernetes-objects/declarative-config/
2. Kubernetes Official Documentation, *Server-Side Apply*: https://kubernetes.io/docs/reference/using-api/server-side-apply/
3. Kubernetes Enhancement Proposal KEP-555, *Server-Side Apply*: https://github.com/kubernetes/enhancements/tree/master/keps/sig-api-machinery/555-server-side-apply
4. Kubernetes Community, *API Conventions (Spec, Status, Generation & Conditions)*: https://github.com/kubernetes/community/blob/master/contributors/devel/sig-architecture/api-conventions.md
5. Kubernetes Source Code, `staging/src/k8s.io/apimachinery/pkg/util/strategicpatch` & `sigs.k8s.io/structured-merge-diff`: https://github.com/kubernetes/kubernetes
6. IETF RFC 6902 (*JSON Patch*) & RFC 7396 (*JSON Merge Patch*): https://datatracker.ietf.org/doc/html/rfc7396
