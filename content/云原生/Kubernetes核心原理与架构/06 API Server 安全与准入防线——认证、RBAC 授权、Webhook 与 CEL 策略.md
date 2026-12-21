---
title: "06 API Server 安全与准入防线——认证、RBAC 授权、Webhook 与 CEL 策略"
date: 2026-12-16
tags: [Kubernetes, 云原生, API Server, 安全]
keywords: [Authentication, RBAC, BoundServiceAccountToken, AdmissionWebhook, ValidatingAdmissionPolicy, MutatingAdmissionPolicy, CEL, NodeAuthorizer]
aliases: [API Server 安全与准入防线, K8s 三级安全防线, CEL 准入策略]
---

# 06 API Server 安全与准入防线——认证、RBAC 授权、Webhook 与 CEL 策略

**摘要：**

在上一篇梳理完 API Server 的请求管线后，每一个发往控制面的 HTTP 请求在真正落盘写入 etcd 之前，还必须依次穿过三道生死门卫：认证、授权与准入控制。本文沿着「401/403/422 报错分界 → 认证链与 Bound Token → 加法模型 RBAC 与提权路径 → 两阶段准入与 Webhook 死锁 → 进程内原生 CEL 策略」这条工程主线，逐层扒开控制面安全防线的设计逻辑与失效边界。文章先借凌晨发布的三种经典报错厘清身份、权限与载荷内容的职责切分，并结合审计事件与 `kubectl auth whoami` 给出快速定界路径；随后拆解 X.509 客户端证书的不可吊销边界与 CSR 轮换机制、`TokenRequest` 短时效投影卷、OIDC 结构化配置与 `system:anonymous` 匿名回落分支；接着阐明为什么 RBAC 坚持只做白名单加法不做 Deny、Node 授权器如何配合 `NodeRestriction` 防节点越权，以及 `escalate`、`bind`、`impersonate` 与聚合标签等等价提权路径；然后剖析 Mutating 串行改写与 Validating 并行校验的顺序盲区，还原外部 Webhook 阻断集群自愈的死锁雪崩回路与四条加固底线；最后重点剖析 Kubernetes 1.30+ GA 并在 1.35+ 广泛替代简单 Webhook 的进程内原生 CEL 准入策略（`ValidatingAdmissionPolicy` 与 `MutatingAdmissionPolicy`），通过完整表达式配置划清进程内求值与外部策略引擎的选型边界，为后续理解状态存储与并发控制铺平道路。

## 从 401、403 与 422 报错说起：API Server 的三道门卫

今天我和你分享的主题是：API Server 的安全与准入防线，也就是认证、RBAC 授权、Webhook 与现代原生 CEL 策略的完整工作机理。

在上一篇文章 [[云原生/Kubernetes核心原理与架构/05 API 对象模型与 API Server 请求管线——GVK、GVR 与从 HTTP 到存储的完整链路|API 对象模型与请求管线]] 中，我已经为你拆解了一个 HTTP 请求进入 `kube-apiserver` 后的 Handler Chain 处理框架，以及 GVK 与 GVR 的类型映射机制。

不过，请求既然来到了控制面大门口，总不能谁送来的 YAML 都照单全收地写进 etcd。在请求穿过编解码层、真正走进 `RESTStorage` 存储层之前，API Server 替整个集群守住了三道先后顺序绝对不可颠倒的门卫。

为了让你一眼看清这三道门卫在现场排查时的差异，我们先来看一个凌晨两点发布窗口里最常撞上的真实报错场景。

假设你的 CI/CD 流水线在深夜自动触发了一次版本发布，往 `prod` 命名空间提交了一批新的 Pod 清单，结果终端突然甩回下面三类截然不同的 HTTP 响应之一：

```json
{
  "kind": "Status",
  "apiVersion": "v1",
  "status": "Failure",
  "message": "Unauthorized",
  "reason": "Unauthorized",
  "code": 401
}
```

```json
{
  "kind": "Status",
  "apiVersion": "v1",
  "status": "Failure",
  "message": "pods is forbidden: User \"system:serviceaccount:prod:ci-deployer\" cannot create resource \"pods\" in API group \"\" in the namespace \"prod\"",
  "reason": "Forbidden",
  "code": 403
}
```

```json
{
  "kind": "Status",
  "apiVersion": "v1",
  "status": "Failure",
  "message": "admission webhook \"validate.policy.example.com\" denied the request: container \"app\" must not use :latest image tag",
  "reason": "Invalid",
  "code": 422
}
```

上面这三段 `Status` 返回体，正是无数集群排障走弯路的分水岭：很多工程师只要看到「被拒绝了」，就习惯性地去翻 RBAC 权限绑定，结果改了半天 `ClusterRoleBinding`，却发现流水线拿着过期的 Token 一直在第一关报 `401`；或者对着 `422` 报错查授权日志，白白耽误了半小时。

其实，这三个状态码精确对应着 API Server 安全模型里的三层分工。

第一道门卫是认证（Authentication），它只回答一个问题：「你是谁？」。如果客户端出示的凭证无效、过期或者签名不对，请求立刻在门口被挡回 `401 Unauthorized`，根本不会往下走。

第二道门卫是授权（Authorization），它建立在「我已经知道你是谁」的前提下，回答第二个问题：「你能对这类资源执行这个动作吗？」。它只关心请求元组里的主体身份、动作动词（Verb）和目标资源路径，完全不翻看 YAML 里面写了什么镜像或端口；如果权限不足，就直接返回 `403 Forbidden`。

第三道门卫是准入控制（Admission Control），也是请求在写进 etcd 之前的最后一道关口，它回答第三个问题：「就算你有权限创建这个对象，你提交的对象内容本身合规吗？」。它可以修改对象字段，也可以一票否决，拒绝时通常返回 `422 Unprocessable Entity` 或 `403 Forbidden`（Webhook 返回自定义拒绝消息时常见 422 或 403，而 Schema 校验与策略拒绝则以字段校验语义为主）。

为了让你对整条安全流水线的位置关系有一个全局坐标，我把请求穿过三道门卫及各失败出口的完整路径画成了下面这张图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    REQ["HTTP 请求到达 kube-apiserver"] --> AUTHN["第一道门卫：认证链<br/>判断你是谁（User / Group / SA）"]
    AUTHN -->|"认证失败且无匿名权限"| E401["返回 401 Unauthorized"]
    AUTHN -->|"认证器内部故障"| E500["返回 500 Internal Server Error"]
    AUTHN -->|"确定身份"| AUTHZ["第二道门卫：授权链<br/>Node / RBAC / Webhook 鉴权"]
    AUTHZ -->|"全部 NoOpinion 或显式 Deny"| E403["返回 403 Forbidden"]
    AUTHZ -->|"任一 Allow 放行"| MUT["第三道门卫前半段：Mutating Admission<br/>内置变更插件 -> Mutating Webhook -> MAP"]
    MUT --> SCHEMA["对象解码与 OpenAPI Schema 校验"]
    SCHEMA -->|"字段非法或 Patch 格式错"| E422A["返回 400 / 422 校验失败"]
    SCHEMA -->|"结构合法"| VAL["第三道门卫后半段：Validating Admission<br/>内置验证插件 -> Validating Webhook -> VAP"]
    VAL -->|"策略拒绝"| E422B["返回 422 / 403 准入拒绝"]
    VAL -->|"全部放行"| ETCD["通过 RESTStorage 写入 etcd"]

    classDef req fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef gate fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef err fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class REQ req
    class AUTHN,AUTHZ,MUT,SCHEMA,VAL gate
    class E401,E500,E403,E422A,E422B err
    class ETCD ok
```

图 1 API Server 三级安全与准入防线的串行关卡与状态码分流

从上图中不难看出，**Kubernetes 安全体系的本质就是「身份识别、权限控制、内容审查」三权分立的纵深防御（Defense in Depth）**。认证只管凭证不问权限，所以你可以随时从静态证书迁移到企业 OIDC 单点登录，而不用重写一条 RBAC 规则；授权只管动作不看载荷，所以内存微秒级的 RBAC 鉴权可以扛住每秒上万次请求，把复杂的字段内容检查留给准入阶段。

在日常排障中，只要你想立刻确认一个请求卡在了第一道还是第二道门卫，最省时间的命令就是先用 `kubectl auth whoami` 问一句 API Server：「你现在把我认成谁？」。

```bash
$ kubectl auth whoami
ATTRIBUTE   VALUE
Username    system:serviceaccount:prod:ci-deployer
Groups      [system:serviceaccounts system:serviceaccounts:prod system:authenticated]
Extra       map[authentication.kubernetes.io/pod-name:[runner-7f8b9] ...]
```

如果这条命令能顺利返回 `Username` 和 `Groups`，就说明第一道认证门卫已经稳稳通过，接下来的排查重心应该立刻转向 RBAC 绑定或准入策略；反之如果它直接报错 `Unauthorized`，你就连一秒钟都不需要浪费在权限表上。

为了把现场排查链路闭环，你还可以顺手加上 `--v=6` 甚至 `--v=8` 来观察 `kubectl` 发起的真实 HTTP 交互，同时在控制面配合审计日志（`audit.k8s.io/v1`）一起对照：

```json
{
  "kind": "Event",
  "apiVersion": "audit.k8s.io/v1",
  "stage": "ResponseComplete",
  "requestURI": "/api/v1/namespaces/prod/pods",
  "verb": "create",
  "user": {
    "username": "system:serviceaccount:prod:ci-deployer",
    "groups": ["system:serviceaccounts", "system:serviceaccounts:prod", "system:authenticated"]
  },
  "responseStatus": {
    "code": 422,
    "reason": "Invalid",
    "message": "admission webhook \"validate.policy.example.com\" denied the request"
  }
}
```

可以看到，审计日志不仅忠实记录了请求在哪个 `stage` 结束、认证器最终提取出了哪一个 `user.username` 和用户组，还把最终拦下请求的 HTTP 状态码与原因原封不动落了盘；一旦你分清了「TLS 握手都没过（连接报错）→ 401（认证失败，日志里没有有效身份或变成匿名）→ 403（认证已过但授权拒绝）→ 422（授权已过但准入拒绝）→ 500（认证器或 Webhook 自身故障）」，凌晨两点的排障方向绝对不会跑偏。把这五个退出码看作请求流水线上的五个里程碑，就能在十秒内把排查半径缩小到唯一一层。

## 第一道门卫：认证链、Bound ServiceAccount Token 与匿名回落

看清了三道门卫的分工，接下来我们推开第一道门，看看认证模块在 `kube-apiserver` 内部究竟是如何运转的。

在深入了解具体凭证之前，你必须先扭转一个从传统数据库或虚拟机管理带过来的习惯：Kubernetes 集群里面根本没有 `User` 这个 API 对象，也没有 `kubectl create user` 这条命令。

Kubernetes 认为「人类用户」的生命周期应该由外部企业身份系统（比如 LDAP、Keycloak、OIDC IdP）或 PKI 证书体系管理，控制面只负责在请求进来时验明正身；唯一被做成集群内一等 API 对象、能用 `kubectl get` 管理的身份，是专门给 Pod 里运行的程序使用的 `ServiceAccount`。

而为了让控制面组件（kubelet、scheduler）、人类运维人员和 Pod 里的微服务能够共存于同一个 6443 端口，API Server 把多种认证插件串联成了一条「责任链」（Authentication Chain）。

当一个 HTTPS 请求抵达时，API Server 会依次询问链上的每一个认证插件（例如 RequestHeader 代理头、X.509 客户端证书、Bearer Token 集合等），**只要链上任意一个插件成功认出了这个请求，认证链就会立刻短路停止**，把提取出的 `user.Info`（包含用户名、UID、用户组和 Extra 扩展属性）交给下一道门卫。

这里有一个在事故现场极为关键的错误分流机制：当某个认证器不认识当前请求（比如请求里没有带客户端证书，或者 Token 不是自己签发的 JWT）时，它必须返回 `ErrNotAuthenticated` 让链条继续往下试；但如果认证器在工作时自身出了故障（比如 Webhook TokenReview 服务不可达，或者 OIDC JWKS 公钥解析异常），它会直接返回内部错误，导致 API Server 向客户端抛出 `500` 而非 `401`——这样就不会把认证器自身的故障伪装成客户端凭证失效。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    R["HTTPS 请求进入认证链"] --> X509{"X.509 客户端证书<br/>--client-ca-file"}
    X509 -->|"验签通过"| OK["短路成功<br/>提取 CN 与 O"]
    X509 -->|"无证书 / 不认识"| BT{"Bearer Token 族<br/>SA Token / OIDC / Bootstrap"}
    X509 -->|"CA 配置损坏等内部错误"| E500["返回 500 错误"]
    BT -->|"SA JWT / OIDC 验签通过"| OK
    BT -->|"全部返回 ErrNotAuthenticated"| ANON{"--anonymous-auth=true？"}
    BT -->|"OIDC/Webhook 自身异常"| E500
    ANON -->|"是（默认开启）"| FALL["赋予身份 system:anonymous<br/>组 system:unauthenticated"]
    ANON -->|"否"| E401["拒绝 401 Unauthorized"]

    classDef req fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef gate fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef warn fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef err fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class R req
    class X509,BT,ANON gate
    class OK ok
    class FALL warn
    class E500,E401 err
```

图 2 认证链的短路放行、内部故障隔离与匿名回落路径

如上图所示，整条认证链最尾端还藏着一个常常被安全扫描器误解、却又不能随便一刀切掉的机制：`--anonymous-auth` 默认是开启的（`true`）。

也就是说，如果一个请求既没带证书也没带 Token（或者只走到了末尾），只要开启了匿名认证，它并不会在认证阶段直接拿到 `401`，而是会被认证链赋予一个特殊身份 `system:anonymous`，并归入 `system:unauthenticated` 用户组，然后照常送进第二道授权门卫接受裁判。

为什么 Kubernetes 默认不关掉匿名认证呢？原因很现实：负载均衡器和 kubelet 探针经常需要匿名访问 `/livez`、`/readyz` 和 `/healthz` 接口来做健康检查。如果贸然加上 `--anonymous-auth=false`，探活请求立刻全军覆没，反手就会把负载均衡器后端全摘光。真正安全的做法是在保留探活通道的同时，确保 `system:unauthenticated` 只绑定了官方在 v1.14 专门拆出来的 `system:public-info-viewer` 角色（只能看健康探活与 `/version`，连 `/api` 列表都看不到），或者利用新版结构化认证配置里的端点白名单精确收口。

与此同时，当所有认证器都拒绝、最终触发 `401` 时，审计分支与错误日志会同步留下清晰指纹。API Server 会在错误日志里聚合打印 `Unable to authenticate the request`，把认证链上每一个尝试过的插件失败原因一并拼进 `err` 数组（例如 `[invalid bearer token, verifying certificate ... failed: x509: certificate signed by unknown authority]`），而在 `audit.k8s.io/v1` 审计日志里，这条记录则落在 `ResponseComplete` 阶段，带着 `responseStatus.code: 401` 与空 `user.username` 落盘，方便事后追溯究竟是凭证过期还是恶意扫描。

搞清楚了整条链的流转逻辑，我们再来拆解链上最核心的三种真实认证凭证。

第一种是 X.509 客户端证书，它是控制面组件内部通信（如 kubelet 连 API Server、`controller-manager` 连 API Server）和集群最高管理员应急入口的基石。只要客户端在 TLS 握手阶段出示了由 `--client-ca-file` 所信任 CA 签发的证书，API Server 就会从证书 Subject 里直接读取 `CN`（Common Name）作为用户名，把所有 `O`（Organization）字段提取成用户组列表。

```bash
$ openssl req -new -key alice.key -out alice.csr -subj "/CN=alice/O=devs/O=qa"
$ openssl x509 -req -in alice.csr -CA /etc/kubernetes/pki/ca.crt -CAkey /etc/kubernetes/pki/ca.key -CAcreateserial -out alice.crt -days 30
```

上面这两条命令生成的客户端证书，在 API Server 眼里就等价于用户名 `alice`、同时属于 `devs` 和 `qa` 两个组，而且验证过程完全在内存里靠公钥数学验签完成，延迟在微秒级，不依赖任何外部网络服务。

不过，X.509 证书有一个极容易被低估的运维代价：Kubernetes API Server 既不查 CRL（证书吊销列表），也不走 OCSP 在线状态协议。换句话说，一张由集群 CA 签发出去的客户端证书，只要没过期，你在服务端根本没有办法单独作废它，唯一彻底废掉它的办法只有换掉整套 CA 根证书。

也正因为这个约束，kubelet 客户端证书绝对不能做成十年有效。kubelet 在开启 `rotateCertificates: true` 之后，会在默认一年期证书剩余寿命落到 30% 到 10% 之间（大约第 255 天到第 328 天）时，自动向 API Server 提交 `CertificateSigningRequest`（`signerName: kubernetes.io/kube-apiserver-client-kubelet`），由 `kube-controller-manager` 里的自动审批和签发控制器接力换出新证书热加载上线：

```bash
$ kubectl get csr
NAME        AGE   SIGNERNAME                                    REQUESTOR                 CONDITION
csr-9k4m2   12m   kubernetes.io/kube-apiserver-client-kubelet   system:node:worker-01     Approved,Issued
csr-7x1p8   4m    kubernetes.io/kubelet-serving                 system:node:worker-01     Pending
```

仔细对比上面输出里的两行 CSR，这里藏着生产运维里最常见的一条分水岭：第一行 `kube-apiserver-client-kubelet` 是节点连控制面的客户端证书，老节点续期时凭借 `system:nodes` 组自带的 `selfnodeclient` 权限，会被 `csrapproving` 控制器自动批准并由 `csrsigning` 用 `--cluster-signing-*` 密钥自动签出；而第二行 `kubelet-serving` 是控制面回连 kubelet 执行 `kubectl logs` 或 `exec` 时的服务端证书，核心控制器刻意绝对不自动批准它——因为任何服务端证书都可以任意申报 SAN 里的 IP 与 DNS，如果不加校验就自动签发，一台被攻陷的节点就能签出冒充其他核心组件的伪造服务端证书。同理，当生产环境真正需要轮换集群根 CA 时，也必须严格遵守「先把新旧 CA 合并放进 `--client-ca-file` 与 `kube-root-ca.crt` 信任集合 → 重签并重启所有组件与 Pod 叶子证书 → 最后才摘除旧 CA」的三步顺序，否则只要提前一步换叶子证书，全集群立刻爆发 `x509: certificate signed by unknown authority`。此外，在对接外部聚合层或前置反代时用到的 RequestHeader 认证（`--requestheader-*`）也和客户端证书强绑定，必须通过 `--requestheader-allowed-names` 把允许传递 `X-Remote-User` 请求头的代理证书 CN 死死锁住，否则任何持有该 CA 签发证书的客户端都能靠伪造请求头冒充任意高权限用户。

第二种则是集群里数量最庞大、演化也最彻底的凭证：ServiceAccount Token。

在 Kubernetes v1.24 之前，每当你创建一个 ServiceAccount，控制器就会顺手在 etcd 里建出一份 `kubernetes.io/service-account-token` 类型的 Secret，里面装着一张没有 `exp` 过期时间、没有 `aud` 受众限制的永久静态 JWT。只要那份 Secret 还躺在 etcd 里，任何人把那串 Token 抄进 CI 变量或不小心打进日志，就拿到了一把永不过期的万能钥匙。

为了彻底堵死这个风险，Kubernetes 从 v1.22 GA 的 `BoundServiceAccountTokenVolume` 开始，并在 v1.24 默认关闭了长效 Secret Token 的自动生成（`LegacyServiceAccountTokenNoAutoGeneration` 门控在 v1.27 彻底固化移除），全面转向基于 `TokenRequest` API 的短时效投影卷（Projected Volume）。同时，对于历史遗留下来的旧式 Secret Token，控制器会打上 `kubernetes.io/legacy-token-last-used` 时间戳，并在超过 `--legacy-service-account-clean-up-period`（默认 1 年）无人使用后先标记 `legacy-token-invalid-since` 拒绝认证（同时写入审计注解与 `invalid_legacy_auto_token_uses_total` 指标），再最终清理删除。

当一个现代 Kubernetes Pod 启动时，kubelet 会替这个 Pod 向 API Server 的 `/serviceaccounts/<name>/token` 子资源发起一次 `TokenRequest`，然后以投影卷的方式把签出来的短时效 JWT 挂进容器的 `/var/run/secrets/kubernetes.io/serviceaccount/token` 路径下，其等价声明如下：

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: payment-worker
  namespace: prod
spec:
  serviceAccountName: payment-sa
  volumes:
  - name: kube-api-access
    projected:
      defaultMode: 420
      sources:
      - serviceAccountToken:
          expirationSeconds: 3600
          path: token
      - configMap:
          name: kube-root-ca.crt
          items:
          - key: ca.crt
            path: ca.crt
      - downwardAPI:
          items:
          - fieldRef:
              fieldPath: metadata.namespace
            path: namespace
```

你可以重点看清这段配置里的两个细节：首先，`expirationSeconds: 3600` 把 Token 的默认寿命压到了 1 小时，kubelet 会在有效期走到大约 80%（约 48 分钟）时主动发起下一次 `TokenRequest`，并用原子切换符号链接的方式原地替换容器内的 `token` 文件；其次，如果你把签发出来的 JWT 用 `base64 -d` 解开中间的 Payload 段，会看到它除了包含 `iss`、`sub` 和 `aud`（绑定到特定集群或外部服务受众）之外，还专门写进了 `kubernetes.io` 对象的 `pod.uid` 绑定声明。

```json
{
  "aud": ["https://kubernetes.default.svc.cluster.local"],
  "exp": 1797419793,
  "iat": 1797416193,
  "iss": "https://kubernetes.default.svc.cluster.local",
  "kubernetes.io": {
    "namespace": "prod",
    "pod": {
      "name": "payment-worker",
      "uid": "9c21d4e8-7a3b-4f10-8c1e-112233445566"
    },
    "serviceaccount": {
      "name": "payment-sa",
      "uid": "a1b2c3d4-0011-2233-4455-66778899aabb"
    }
  },
  "sub": "system:serviceaccount:prod:payment-sa"
}
```

正是因为载荷里绑定了 Pod 的 UID，一旦这个 Pod 被删除，API Server 在校验证书链与内存缓存时发现对应的 Pod UID 已经消失，哪怕这张 Token 距离 `exp` 还有 50 分钟，也会立刻被判定失效并返回 `401`。

此外，运维实践里还有两个高频踩坑点必须盯紧：第一个是如果控制面依然开着兼容老客户端的 `--service-account-extend-token-expiration=true` 参数，集群即使升级到了新版本，依然可能把 Pod 投影 Token 的实际 `exp` 悄悄拉长到一年；第二个则是多控制面集群之间的 `--api-audiences` 参数错配——如果三台 API Server 实例里有一台漏配或写错了受众字符串，同一张合法的 Token 经过四层负载均衡轮询分发后，就会表现出「三分之一的请求诡异报 `401 unable to match the audience`，重放一次又莫名成功」的症状。而对于那些压根不需要访问 API Server 的普通业务 Pod，最彻底的加固就是在 ServiceAccount 或 Pod 上直接写明 `automountServiceAccountToken: false`，连凭证文件都不挂进去，如果业务确实只需要临时调用一次，也可以通过 `kubectl create token ci-deployer -n prod --duration=15m` 走 `TokenRequest` API 按需签发。

第三种面向人类用户和外部流水线的主流方式，则是 OIDC（OpenID Connect）与现代结构化认证配置。

传统上运维通过 `--oidc-issuer-url`、`--oidc-client-id`、`--oidc-username-claim` 和 `--oidc-groups-claim` 让 API Server 去拉取企业 IdP 的发现文档与 JWKS 公钥，在本地无状态验签用户携带的 ID Token。但命令行参数不仅天生只能对接一套 IdP，还没法对不同的 Claim 做条件过滤，而且当 `--oidc-username-claim` 不是 `email` 时，API Server 会默认把用户名拼成 `<issuer URL>#<claim>` 的冗长格式，导致企业员工虽然在 IdP 登录成功，进到集群后却因为跟 RBAC 里写的名字对不上而全员报 `403`。

为此，Kubernetes 在 v1.30 引入 Beta 并在 v1.34 进入 GA 的 `--authentication-config`（`AuthenticationConfiguration`）允许你在配置文件里同时接入多个企业 IdP，直接用 CEL 表达式把 `claim` 映射成带有条件约束的用户名，甚至把匿名认证精细收口到特定的健康检查路径：

```yaml
apiVersion: apiserver.config.k8s.io/v1
kind: AuthenticationConfiguration
jwt:
- issuer:
    url: https://sso.example.com/realms/prod
    audiences:
    - kubernetes-prod
  claimValidationRules:
  - expression: "claims.email_verified == true"
    message: "email must be verified before accessing cluster"
  claimMappings:
    username:
      expression: "'oidc:' + claims.email"
    groups:
      expression: "claims.groups.map(g, 'oidc:' + g)"
anonymous:
  enabled: true
  conditions:
  - path: /livez
  - path: /readyz
  - path: /healthz
```

上面这份结构化配置一眼就能看出它的工程价值：`claimValidationRules` 在认证层就直接拦截了未验证邮箱的账号，`claimMappings` 用统一的 `oidc:` 前缀替代了难读的 URL 拼接，而底下的 `anonymous.conditions` 则把默认过宽的匿名开关严格锁死在了 `/livez`、`/readyz` 和 `/healthz` 这三个探活路径上。需要注意两条操作边界：第一，`--authentication-config` 与旧式 `--oidc-*` 参数、`--anonymous-auth` 在启动时严格互斥，灰度升级时若忘了删掉旧参数，API Server 会直接拒绝启动；第二，JWT 里的 `exp` 和 `nbf` 校验没有容忍窗口，控制面宿主机如果没做好 NTP 时钟同步，哪怕漂移几分钟就会触发无规律的 `401 oidc: token is expired`，同时还硬性禁止任何映射规则生成以 `system:` 开头的用户名，彻底封死通过外部 IdP 冒充控制面系统身份的可能。

除了前面讲的三种主力凭证，真实生产环境里还有两类容易被遗忘的认证尾端必须定期清查：一类是静态 Token 文件（`--token-auth-file` 指向的 CSV 明文），它的令牌永久有效、修改文件不重启就不生效，稳态集群里留下它就等于在磁盘上放了永续万能钥匙；另一类是节点入群时用的 Bootstrap Token（`--enable-bootstrap-token-auth`），`kubeadm` 生成时默认只给 24 小时有效期，但如果 `kube-controller-manager` 没有打开 `tokencleaner` 控制器，过期的 Secret 依然会长期躺在 `kube-system` 里堆积成隐患。另外，如果你的集群挂了 Webhook TokenReview 认证器对接自研 IAM，要记住 API Server 对同一张 Token 的认证结果默认缓存 2 分钟（`--authentication-token-webhook-cache-ttl`），也就是说在外部系统里吊销了某个员工的令牌后，最长仍有两分钟的失效延迟窗口。

## 第二道门卫：为什么 RBAC 只做白名单加法，以及隐蔽的提权路径

通过第一道认证门卫拿到了明确的 `Username` 和 `Groups` 后，请求就来到了第二道门卫：授权层。

生产级的 `kube-apiserver` 通常开启 `--authorization-mode=Node,RBAC`（必要时可借助 v1.32 GA 的 `--authorization-config` 在后面挂载多个带 `failurePolicy` 与 CEL `matchConditions` 的外部 Webhook 授权器）。这里面，真正负责绝大多数人类用户、ServiceAccount 与控制器权限裁决的，就是 RBAC（Role-Based Access Control，基于角色的访问控制）。

刚接触 RBAC 的工程师经常会提出一个非常自然的诉求：我能不能给开发团队绑定一个命名空间管理员角色，然后单独再写一条规则，禁止他们 `delete` 核心的 `ConfigMap` 或者禁止访问 `Secret`？

答案是否定的。**Kubernetes RBAC 从第一天起就被刻意设计成「纯白名单加法模型」：权限只能通过绑定不断做并集累加，规范里根本不存在任何否定（Deny）规则**。

为什么要做这样一个「看起来表达力不够」的取舍呢？原因就在于声明式系统与 GitOps 对可预测性的要求。如果 RBAC 允许既有 Allow 又有 Deny，当一个用户同时属于三个组、跨了五份 YAML 文件时，到底哪条 Deny 覆盖哪条 Allow、规则先后顺序怎么算、删掉一条规则会不会意外放开另一条通道，马上就会变得像早期 ABAC 那样难以心算。而只做纯加法并集之后，每一份 `RoleBinding` 的效果都是完全独立、可静态叠加的——只要不授予，就没有权限。

不过，这个设计也带来了一个你必须时刻盯紧的工程后果：一旦某人因为历史原因被绑定了过宽的角色，你永远不可能通过「再绑一个更小的只读角色」去覆盖或收紧他；撤销权限的唯一合法动作，就是删除对应的 Binding 或修改原 Role 的规则。

在结构上，RBAC 由两组四个对象组成：作用域限定在单个命名空间内的 `Role` 与 `RoleBinding`，以及集群全局作用域的 `ClusterRole` 与 `ClusterRoleBinding`。在日常落地中，最推荐的复用模式是「集群级定义模板 + 命名空间级绑定」——也就是用 `ClusterRole` 声明一套通用的只读或部署权限模板，然后在不同业务团队自己的命名空间里用 `RoleBinding` 去引用它，因为权限的作用域永远由 Binding 对象自身所在的位置决定。

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: workload-readonly
rules:
- apiGroups: ["", "apps"]
  resources: ["pods", "pods/log", "deployments"]
  verbs: ["get", "list", "watch"]
```

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: dev-team-readonly
  namespace: payments
subjects:
- kind: Group
  name: oidc:payments-devs
  apiGroup: rbac.authorization.k8s.io
roleRef:
  kind: ClusterRole
  name: workload-readonly
  apiGroup: rbac.authorization.k8s.io
```

从这两段配置可以清楚地看到 RBAC 的作用域边界：虽然上面定义的 `workload-readonly` 是一个集群级的 `ClusterRole`，但由于下方引用它的是位于 `payments` 命名空间内的 `RoleBinding`，因此 `oidc:payments-devs` 这个组最终拿到的权限被严格锁死在 `payments` 命名空间内部，既无法跨命名空间偷看隔壁团队的 Pod，也不含 `secrets` 和 `pods/exec` 这两类高危资源。

另外，在日常通过 GitOps 维护 RBAC 清单时，还有一个常被用错的工具细节：`kubectl apply` 并不擅长管 RBAC。因为 Binding 对象上的 `roleRef` 是不可变字段，一旦你想把绑定的角色从 `view` 换成 `edit`，`kubectl apply` 会直接报不可变字段错误而失败；而专门用来对账 RBAC 的 `kubectl auth reconcile -f rbac/ --dry-run=server` 不仅会自动完成重建，还会按规则集合做语义对比，并在加上 `--remove-extra-permissions` 时清理掉别人手工多加的规则。同时需要注意，所有内置默认角色和默认绑定都带着 `rbac.authorization.kubernetes.io/autoupdate: "true"` 注解，如果你直接删掉某个默认绑定指望永久封堵，下次 `kube-apiserver` 重启时引导逻辑就会自动把它补回来，除非显式把该注解改成 `"false"`。

看完了 RBAC，我们再回头看一眼 `--authorization-mode=Node,RBAC` 里排在最前面的那个 `Node` 授权器，很多人经常把它忽略，可它恰恰是防止集群雪崩的关键防线。

试想一下：一个拥有 500 个节点的集群里，每台机器上的 `kubelet` 都需要向 API Server 读写 Pod、Secret、ConfigMap 和 PV/PVC 信息。如果我们只用 RBAC 给所有 `kubelet` 绑定一个允许 `get secrets` 的 `ClusterRole`，那么只要某一台边缘业务节点被攻击者逃逸拿下、拿到了那台节点上的 kubelet 证书，攻击者立刻就能顺藤摸瓜把全集群几百个命名空间里的所有核心数据库 Secret 全部读空。

`Node` 授权器正是为了堵住这个洞而生的。它专门盯着以 `system:node:<nodeName>` 为用户名且属于 `system:nodes` 组的请求，在 API Server 内存里实时维护了一张「节点 → 调度到该节点上的 Pod → 这些 Pod 引用的 Secret、ConfigMap、PVC 与 VolumeAttachment」的引用关系图。只有当某台节点上的某个 Pod 确实声明挂载了 `prod/db-secret` 时，`Node` 授权器才会放行这台 `kubelet` 对该 Secret 的读取；而对于其他节点上 Pod 所引用的机密，哪怕在同一命名空间里，也一律拒绝。

同时需要注意的是，光有 `Node` 授权器还不够，它必须与第三道门卫里的内置 `NodeRestriction` 准入插件成对启用：授权器负责管住节点「能读谁」，而 `NodeRestriction` 准入插件则负责在写入时管住节点「只能改自己名下的 `Node` 对象和自己节点上的 `Pod` 状态」，防止被攻陷的节点篡改其他节点的 `Node` 对象，或者往自己机器的 `Node` 标签里偷偷写入 `node-restriction.kubernetes.io/` 前缀以外的高敏感调度标签来诱骗核心支付 Pod 调度过来。如果一个自建集群漏开了 `NodeRestriction`，`Node` 授权器那张精巧的引用保护图就会被节点自己伪造调度状态绕过去。

为了让不同授权器在组合时的行为特征一目了然，我把目前 Kubernetes 支持的四类授权器整理在了下面这张对照表里。

| 授权模式 | 判定依据与数据源 | 典型适用对象 | 关键工程边界与失效代价 |
| :--- | :--- | :--- | :--- |
| Node | 内存对象引用图（`Node` 到 `Pod` 再到 `Secret`/`ConfigMap`） | `system:nodes` 组内的 `kubelet` | 必须配合 `NodeRestriction` 准入插件才能拦住跨节点伪造修改 |
| RBAC | `Role`/`ClusterRole` 与 Binding 的纯白名单并集 | 人类用户、ServiceAccount、Operator | 无 Deny 规则，只能删绑定或改 Role 收权；`resourceNames` 不约束 `list`/`watch`/`create` |
| Webhook | 外部策略服务返回的 `SubjectAccessReview` | 对接企业 IAM 或按时间窗审批 | 每次决策走同步 RPC；可用 `--authorization-config`（v1.32 GA）配 `failurePolicy` 与缓存 TTL |
| ABAC | 控制面本地静态 JSON 策略文件 | v1.8 之前的历史遗留集群 | 改规则需重启 API Server、无法通过 API 审计，CIS 基线要求彻底关闭 |

上表最后还点出了几个极其容易在审计时看走眼的细节，其中排在第一位的就是 `resourceNames` 盲区：如果你在 Role 里写了一条允许对 `secrets` 执行 `["get", "list", "watch"]` 并加上 `resourceNames: ["app-secret"]`，你以为限制住了只读一个密钥，但实际上因为 `list` 和 `watch` 默认无法在服务端按单个名过滤（除非客户端主动传字段选择器），这个规则的真实效果取决于具体资源实现，在安全审计上绝对不能把带 `list`/`watch` 的 `resourceNames` 当成安全边界。

在实际工作中，当我们需要快速验证某个身份此刻到底拥有什么有效权限时，最直接的武器依然是 `kubectl auth can-i`：

```bash
$ kubectl auth can-i create pods --as=system:serviceaccount:prod:ci-deployer -n prod
yes
$ kubectl auth can-i create pods/exec --as=system:serviceaccount:prod:ci-deployer -n prod
no
$ kubectl auth can-i --list --as=system:serviceaccount:prod:ci-deployer -n prod
```

执行完上面的命令后，你需要看懂它背后的两套 API 机制：单点判定走的是 `SelfSubjectAccessReview`，而 `--list` 走的是 `SelfSubjectRulesReview`。需要明确的是，`--list` 只汇总所有 `ClusterRoleBinding` 加上当前指定命名空间的 `RoleBinding`，而且如果集群接了外部 Webhook 授权器，返回的 `status.incomplete` 会变成 `true`，因此「清单里列出来的权限它一定有」，但反过来清单里没写并不代表绝对不能访问其他命名空间。同时，命令里的 `--as` 模拟参数本身需要调用者拥有集群级的 `impersonate` 权限——而这正是接下来我们要盘点的等价提权路径之一。

在安全审计中，很多管理员只盯着 `cluster-admin` 和通配符 `*` 检查，却漏掉了五条在 RBAC 里同样可以直接完成「等价提权」的隐蔽路径：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    LOW["低权限主体（无 cluster-admin）"] --> P1["持有 escalate 动词<br/>可向 Role 写入自身未拥有的规则"]
    LOW --> P2["持有 bind 动词且缺 resourceNames<br/>可创建 Binding 引用 cluster-admin"]
    LOW --> P3["持有 impersonate 动词<br/>直接伪装成 system:masters 或高权 SA"]
    LOW --> P4["持有 create pods 或 pods/exec<br/>起 Pod 挂载本 NS 任意 Secret 与 SA"]
    LOW --> P5["持有 update clusterroles 改标签<br/>打上 aggregate-to-admin 自动注入规则"]

    P1 --> ADMIN["等价夺取集群或命名空间最高控制权"]
    P2 --> ADMIN
    P3 --> ADMIN
    P4 --> NS["等价夺取当前命名空间全部机密与身份"]
    P5 --> ADMIN

    classDef src fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef path fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef high fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class LOW src
    class P1,P2,P3,P4,P5 path
    class ADMIN,NS high
```

图 3 RBAC 体制下无需直接拥有 cluster-admin 即可触发的五条等价提权路径

从上图中不难看出，RBAC 自身其实自带了一道「防自我提权护栏」：正常情况下，一个用户创建或修改角色时，只能授予自己已经拥有的权限；创建或修改绑定时，也只能绑定自己权限覆盖范围内的角色。但是，一旦有人把 `escalate`（允许超越自身权限修改 Role）或没有用 `resourceNames` 收窄的 `bind`（允许把任意 ClusterRole 绑给自己或别人）授了出去，这道护栏立刻形同虚设。比如在下面这段看似用于「委派授权」的 `ClusterRole` 里，只要第 10 行的 `resourceNames` 被运维随手删掉，持有这个角色的人立刻就能把 `cluster-admin` 绑到自己头上：

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: namespace-role-grantor
rules:
- apiGroups: ["rbac.authorization.k8s.io"]
  resources: ["rolebindings"]
  verbs: ["create"]
- apiGroups: ["rbac.authorization.k8s.io"]
  resources: ["clusterroles"]
  verbs: ["bind"]
  resourceNames: ["admin", "edit", "view"]
```

同样致命的还有两个看似日常的通道：一个是 `impersonate`，在早期版本里只要拿到对 `users`/`groups`/`serviceaccounts` 的模拟权限就可以原地化身任何人（为了解决这个问题，Kubernetes 1.35 Alpha 与 1.36 Beta 引入了 `ConstrainedImpersonation` 来约束模拟目标与可执行动作）；另一个则是 `ClusterRole` 的 `aggregationRule` 聚合机制——哪怕用户没有 `escalate` 权限，只要他被允许 `patch` 某个普通 `ClusterRole` 的 `metadata.labels` 并打上 `rbac.authorization.k8s.io/aggregate-to-admin: "true"`，`kube-controller-manager` 里的聚合控制器就会立刻用 Server-Side Apply 强制覆写内置 `admin` 角色的 `.rules` 字段把这条新规则灌进去，甚至连自带的 `edit` 角色也默认包含 `pods/exec`、`secrets` 读写和 `serviceaccounts/token` 签发权限（只有 `view` 是刻意切出来不含 Secret 的只读边界，但也依然能读 `pods/log`），而对 `nodes/proxy` 的 `get` 动词看似只读、实则可以通过 WebSocket 直接绕过审计与准入去调用任意节点上的 kubelet API。至于 `system:masters` 组，它则是硬编码在授权器里的紧急旁路，连 Webhook 授权器都收不到它的请求，生产集群的 `admin.conf` 绝对不能当成日常账号随便分发。

正因为 RBAC 只能做纯加法并集、无法在配置里写 Deny 规则，**最小权限治理在生产集群里绝不是一次性的配置动作，而是依赖持续基线审计的闭环过程**。对于已经在跑的业务 ServiceAccount，你可以定期拉取 `Metadata` 级别的审计日志，配合 `audit2rbac` 这类工具反推出服务在过去一周实际调用过的最低权限下界（注意审计日志只记录没被 403 拦住过的请求，因此它只能用于收紧旧权限或给新服务打草稿，不能直接用来盲目放权），再用前文的 `kubectl auth can-i --list` 快照对比去抓出过去一段时间内悄悄漂移扩大的绑定。在性能与排障侧，RBAC 授权器之所以能扛住上万 QPS 的鉴权压力，是因为所有 `Role` 和 `ClusterRoleBinding` 都全量缓存在 API Server 内存里，一次匹配只需要几微秒；而当你怀疑究竟是 RBAC 拒绝还是外部 Webhook 授权器出了故障时，可以直接观察 `apiserver_authorization_decisions_total` 指标里按 `type` 和 `decision`（`allowed`/`denied`/`error`）拆出来的计数，从而一眼区分策略拒绝与外部依赖超时。

## 第三道门卫：两阶段准入控制与 Webhook 死锁雪崩

请求过五关斩六将拿到了 `Allow` 放行条，终于站在了写入 etcd 之前的最后一道门槛：准入控制（Admission Control）。

为什么授权通过了还非要再加一层准入控制呢？原因其实很直观：RBAC 只能校验「张三能不能在 `prod` 命名空间 `create pods`」，却根本看不懂 YAML 里面是不是写了 `privileged: true`、`hostPath: /var/run/docker.sock` 或者 `image: nginx:latest`。所有涉及「对象内部字段改写」和「细粒度内容合规检查」的规则，全部压在准入控制这一层。

进入准入阶段后，请求并不会一股脑儿直接审完，而是必须严格走完「先 Mutating（变更）→ 再 Schema 校验 → 后 Validating（验证）」的两阶段流水线。

这个先后顺序的设计逻辑其实很容易想通：假如有个 Mutating 插件要自动为没有声明 `serviceAccountName` 的 Pod 注入 `default` 账号，或者自动注入一套 Istio Sidecar 容器，那么 Validating 阶段只有站在它后面，才能审查到经过改写后「即将真正落进 etcd 的最终对象」。如果顺序反过来，一个先通过验证的对象被后面的 Mutating 插件改出了越界参数，不合规的垃圾数据就直接溜进了存储层。

值得一提的是，在这个阶段内部还住着一位工程师们非常熟悉、却经常不知道它具体落脚在哪里的内置准入插件——`PodSecurity`（Pod Security Admission，从 Kubernetes v1.25 起正式取代被废弃的 `PodSecurityPolicy`）。它直接工作在 Validating 阶段，把安全标准清晰地切成了 `Privileged`（无限制，供 CNI 与存储系统组件使用）、`Baseline`（禁止 `privileged`、`hostNetwork`、`hostPID`、`hostPath` 等特权逃逸项）和 `Restricted`（进一步强制 `runAsNonRoot: true`、`allowPrivilegeEscalation: false`、只读根文件系统及丢弃全部 Linux Capabilities）三个递增级别，并且支持 `enforce`（直接拒绝）、`audit`（只记审计日志）和 `warn`（返回终端告警）三种模式并存，只需要在命名空间上打几行 `pod-security.kubernetes.io/enforce: restricted` 标签就能零外部依赖生效。不过也正因为它在架构上紧贴 Pod 特权字段，你无法指望它去检查诸如「Pod 引用的 `serviceAccountName` 是不是白名单账号」「容器能不能挂载隔壁业务 Secret」或者「容器镜像有没有带 `:latest` 标签」这类业务治理规则——这正是动态扩展准入的用武之地。

然而，正因为两个阶段有严格的先后时序，在真实生产环境里有一个非常隐蔽的「顺序盲区」特别容易让人踩坑：

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant C as "客户端（kubectl / 控制器）"
    participant API as "API Server 准入管线"
    participant MWH as "Mutating Webhook（如 Sidecar 注入）"
    participant SCH as "解码与 OpenAPI Schema 校验"
    participant VWH as "Validating Webhook / CEL 策略"

    C->>API: "1. 提交创建 Pod 请求"
    API->>API: "2. 内置 Mutating 插件（LimitRanger 注入默认资源）"
    API->>MWH: "3. 串行调用 Mutating Webhook（按名称字典序）"
    MWH-->>API: "4. 返回 JSONPatch（追加新 Sidecar 容器）"
    API->>SCH: "5. 应用 Patch 并执行 OpenAPI Schema 校验"
    API->>API: "6. 内置 Validating 插件（LimitRanger 校验与 PodSecurity）"
    API->>VWH: "7. 并行调用所有 Validating 检查"
    VWH-->>API: "8. 全部 Allowed 放行或 Denied 拒绝"
    API-->>C: "9. 落盘 etcd 并返回 201 / 或拒绝 422"
```

图 4 两阶段准入管线时序与内置插件和 Webhook 的先后顺序盲区

把目光盯在上面时序图里的第 2 步和第 4 步，你就能立刻发现一个极其反直觉的盲区：同一个内置 `LimitRanger` 插件，其实被劈成了两半分别挂在 Mutating 开头和 Validating 开头。第 2 步时 `LimitRanger` 给用户提交的业务容器填好了默认的 `requests` 和 `limits`，然后请求走到第 3、4 步，由外部的 Mutating Webhook 往 Pod 里新塞进去一只 Sidecar 容器。等流程走到第 6 步做验证时，这只后插入的 Sidecar 容器压根没赶上第 2 步的默认值注入，于是如果这个 Webhook 自己的注入模板忘了写资源声明，这只 Sidecar 就会以空 `requests` 溜进调度账本（或者如果带了超大值被第 6 步拒绝）。

除此之外，Mutating 阶段与 Validating 阶段的并发机制也截然不同：所有 `MutatingWebhookConfiguration` 里的 Webhook 是按照配置名称字典序串行依次调用的，如果排在后面的 Webhook 修改了前面已经改过的字段，只有设置了 `reinvocationPolicy: IfNeeded` 时，前一个 Webhook 才会被重入再算一遍（代价是增加延迟与重试复杂度）；而进入 Validating 阶段后，为了尽量压低写路径延迟，所有的 Validating Webhook 与原生准入策略都是并行调用的，谁也不能依赖另一个谁先跑完，任何一方返回拒绝或故障（视 `failurePolicy` 而定），请求即刻中止。同时，在执行 `--dry-run=server` 试跑时，只有老实声明了 `sideEffects: None` 或 `NoneOnDryRun` 的 Webhook 才会被安全调用，如果某个 Webhook 谎报 `None` 却在代码里偷偷往外部发工单或扣费，就会在预演阶段直接酿成真实事故。

真正让无数大型生产集群在深夜彻底瘫痪的，还不是顺序盲区，而是 Admission Webhook 本身作为集群写入路径上唯一跨网络同步 RPC 所带来的「死锁雪崩」。

为了看清 Webhook 配置到底是如何把集群可用性绑在同一根绳上的，我们先来看一份生产环境下经过加固的 `ValidatingWebhookConfiguration` 典型片段：

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingWebhookConfiguration
metadata:
  name: image-policy-webhook
webhooks:
- name: image-check.policy-system.svc
  admissionReviewVersions: ["v1"]
  sideEffects: None
  failurePolicy: Fail
  timeoutSeconds: 3
  matchPolicy: Equivalent
  namespaceSelector:
    matchExpressions:
    - key: kubernetes.io/metadata.name
      operator: NotIn
      values: ["kube-system", "policy-system"]
  rules:
  - apiGroups: ["", "apps"]
    apiVersions: ["v1"]
    operations: ["CREATE", "UPDATE"]
    resources: ["pods", "deployments"]
  clientConfig:
    service:
      name: policy-webhook
      namespace: policy-system
      path: /validate
    caBundle: LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0t...
```

这份配置之所以刻意写全了 `namespaceSelector`、`timeoutSeconds: 3` 与窄化的 `rules`，背后全是用血泪换来的教训。让我们反过来推演一次，如果运维或者 Helm Chart 偷懒把 `namespaceSelector` 留空，并沿用了 `admissionregistration.k8s.io/v1` 的默认字段 `failurePolicy: Fail` 与 `timeoutSeconds: 10`，一次普通的生产级死锁是怎样在几分钟内把整座控制面拖死的：

1. 业务方或 `ReplicaSet` 控制器想要拉起新的业务 Pod，请求到达 API Server 准入阶段；
2. API Server 同步发起 HTTPS 请求调用该 Webhook，但由于承载 Webhook Pod 的节点恰好内存驱逐、服务端证书刚刚过期，或者某条 NetworkPolicy 误拦了 API Server 到 Pod IP 的 443 流量，调用全部超时或握手失败；
3. 因为 `failurePolicy: Fail` 生效，API Server 直接拒绝所有 Pod 的创建和更新请求，并且每一个卡满 `timeoutSeconds: 10` 秒的并发调用都在死死占着 API Server 的 APF 并发席位——哪怕一个 300 节点的集群平时只承受几十 QPS 的稳态写入，只要发布窗口一下子涌进来几十个 Pod 重建，排队队列瞬间被拖爆，大量原本健康的写操作跟着超时返回 `429` 或 `500`；
4. 最致命的是第 4 步：哪怕负责策略服务的 `Deployment` 控制器察觉到 Webhook 自己的 Pod 挂了，想要赶紧重建一个新 Webhook Pod 来恢复服务——可这个新建 Webhook Pod 的请求，同样必须经过 API Server 的准入控制阶段，同样会去调用已经失联的它自己，于是被 `failurePolicy: Fail` 当场枪毙。

**这就是控制面在外部准入下最危险的自锁死循环：Webhook 服务依赖 Pod 重建来恢复健康，而整个集群的 Pod 创建权又死死卡在这个已经失联的 Webhook 手里。** 如果这份 Webhook 配置当初连 `rules` 都图省事写成了 `apiGroups: ["*"]`、`resources: ["*"]`，连运维人员执行 `kubectl delete validatingwebhookconfiguration` 试图把它自己摘掉的写请求，都会被它自己给拦截超时，最后逼得平台团队只能绕过 API Server 停用准入插件重启控制面。甚至连 `caBundle` 的日常证书轮换都会在多实例 API Server 间制造出隐蔽的「间歇性失败窗口」：必须先往 `caBundle` 里追加新旧双 CA 等待所有 API Server 的 Informer 收敛，再更换 Webhook 服务端的证书，确认错误率归零后才能摘除旧 CA，否则照样在窗口内触发大面积调用失败。

因此，要从结构上拆掉这颗炸弹，外部 Webhook 的配置必须死守四条底线：第一，通过 `namespaceSelector` 匹配系统自动注入的不可变标签 `kubernetes.io/metadata.name NotIn [kube-system, policy-system]`，永远把控制面和策略组件自身的生存空间摘出外部 Webhook 的管辖圈（注意，被排除出去的命名空间需要靠严格 RBAC 或下文介绍的进程内 CEL 策略来兜底）；第二，按策略性质拆分 `failurePolicy`，像 Sidecar 注入这类增强型能力优先考虑 `Ignore`（事后可用巡检补齐），只有安全硬底线才配 `Fail` 并且绝不写 `*/*` 全资源通配；第三，多副本（至少 3 副本）配合 `PodDisruptionBudget` 与跨节点拓扑打散，再把 `timeoutSeconds` 压到 P99 延迟的两三倍（通常 2–5 秒，而不是默认 10 秒甚至 30 秒），避免慢 Webhook 占满 API Server 并发席位；第四，也是最彻底的治本之道——把能用纯表达式描述的校验与简单变更，彻底搬回 API Server 进程内部。

## 进程内原生防线：CEL 准入策略（ValidatingAdmissionPolicy 与 MutatingAdmissionPolicy）

顺着「消除写入路径上的外部网络依赖与死锁风险」这条思路，Kubernetes 社区把 Google 开源的通用表达式语言 CEL（Common Expression Language）直接编译进了 `kube-apiserver` 进程内部，带来了云原生策略治理的划时代演进：ValidatingAdmissionPolicy（KEP-3488，v1.26 Alpha、v1.28 Beta、v1.30 正式 GA）与 MutatingAdmissionPolicy（KEP-3962，v1.32 Alpha、v1.34 Beta 并在 v1.35+ 生产广泛落地、v1.36 转 GA）。

在过去，哪怕你只是想写一条「禁止 Pod 使用 `:latest` 镜像标签」或者「强制每个容器必须声明内存限额」的简单规则，也不得不在集群里部署一套庞大的 Gatekeeper 或 Kyverno，养着额外的控制器 Pod、CRD、Service、TLS 证书与轮换脚本，顺便承担一次次跨进程 HTTPS 往返的毫秒级延迟和雪崩风险。

而使用原生 CEL 准入策略之后，整件事变成了一次纯内存的函数调用：你在集群里提交声明式的策略对象，API Server 在加载时就已经将 CEL 表达式静态编译并做完类型检查与复杂度预算校验，当写请求流过准入阶段时，API Server 直接在本地进程内存里以微秒到亚毫秒级的极低开销完成求值，零网络跳转、零证书维护、绝不发生自愈死锁——就算集群刚刚经历全节点重启、所有业务 Pod 都还没起来，进程内的 CEL 规则依然精准生效。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph EXT["传统外部 Webhook 路径（进程外同步 RPC）"]
        A1["kube-apiserver"] -->|"HTTPS / TLS 握手<br/>Service -> Pod IP"| W1["Webhook Pod<br/>依赖副本 / PDB / 证书 / 网络"]
        W1 -->|"Timeout 10s 或 5xx<br/>触发 failurePolicy 雪崩"| A1
    end

    subgraph INT["原生 CEL 准入路径（进程内直接求值）"]
        A2["kube-apiserver 进程内"] -->|"零网络开销<br/>微秒级内存计算"| C1["CEL 编译后字节码<br/>访问 object / oldObject / params / authorizer"]
        C1 -->|"直接返回 Deny / Warn / Audit<br/>或 ApplyConfiguration Patch"| A2
    end

    classDef api fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef risk fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef safe fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class A1,A2 api
    class W1 risk
    class C1 safe
```

图 5 外部 Admission Webhook 同步 RPC 路径与进程内原生 CEL 准入求值路径对比

从上图中不难看出，原生 CEL 策略之所以能够彻底替代绝大部分常规 Webhook，是因为它把策略定义与策略绑定解耦成了两个独立对象：`Policy` 负责「怎么检查或怎么改写」，`PolicyBinding` 负责「管哪些命名空间、带什么参数、违规了怎么处置」。

我们直接来看一个生产环境里非常实用的 `ValidatingAdmissionPolicy` 完整示例。这份策略通过配置化的方式，要求命名空间下所有新创建或更新的 Deployment 必须显式配置内存上限，并且所有容器镜像严禁使用 `:latest` 标签，甚至允许通过绑定的 ConfigMap 动态调整镜像前缀白名单。

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata:
  name: check-deployment-safety
spec:
  failurePolicy: Fail
  paramKind:
    apiVersion: v1
    kind: ConfigMap
  matchConstraints:
    resourceRules:
    - apiGroups: ["apps"]
      apiVersions: ["v1"]
      operations: ["CREATE", "UPDATE"]
      resources: ["deployments"]
  matchConditions:
  - name: skip-system-deployer
    expression: "!('system:masters' in request.userInfo.groups)"
  variables:
  - name: containers
    expression: "object.spec.template.spec.containers"
  - name: allowedPrefix
    expression: "params.data.allowedRegistryPrefix"
  validations:
  - expression: "variables.containers.all(c, has(c.resources.limits) && ('memory' in c.resources.limits))"
    message: "all containers in Deployment must specify memory limits"
  - expression: "variables.containers.all(c, !c.image.endsWith(':latest') && c.image.startsWith(variables.allowedPrefix))"
    messageExpression: "'container image must come from ' + variables.allowedPrefix + ' and avoid :latest tag'"
```

紧接着，我们需要通过一份 `ValidatingAdmissionPolicyBinding` 把上面的策略真正激活，并利用 `validationActions` 实现渐进式的灰度发布：

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata:
  name: check-deployment-safety-prod
spec:
  policyName: check-deployment-safety
  validationActions: ["Deny", "Audit"]
  paramRef:
    name: deployment-policy-params
    namespace: policy-system
    parameterNotFoundAction: Deny
  matchResources:
    namespaceSelector:
      matchLabels:
        env: prod
```

让我们逐段拆解这两份 YAML 里的几个核心能力：第一，`matchConditions` 允许你在真正执行主规则前先用一句轻量的 CEL 做前置短路（同样也可以用在传统 Webhook 上过滤 90% 的无关请求，直接省掉无效的 HTTP 调用）；第二，`variables` 把重复用到的嵌套路径 `object.spec.template.spec.containers` 提前抽成局部变量，既精简了写法，又直接压低了 CEL 的运行期计算代价分值；第三，在 `validations` 里，除了校验对象当前内容 `object`、旧版本 `oldObject` 和请求上下文 `request` 之外，甚至可以通过 `params` 读取外部挂载的 ConfigMap 或 CRD 参数对象，并用 `messageExpression` 动态拼接清晰可读的排障提示——同时注意 Binding 里必填的 `parameterNotFoundAction: Deny`（或 `Allow`），当参数 ConfigMap 还没创建或被误删时，它可以明确接管缺失分支，比外部 Webhook 读取不到配置直接抛 500 崩溃可控得多；第四，Binding 里的 `validationActions` 可以同时指定 `Warn`、`Audit` 或 `Deny`（还可以配合 `auditAnnotations` 在审计日志里注入精确的违规标签），让你在上线新规范前先开一两周 `Warn + Audit` 摸底而不一上来就阻断业务发布，不过需要留意的是，所有使用同一份参数对象的绑定会在改参数时瞬间全量生效，想要灰度切换只能通过多份 Binding 分别匹配不同的命名空间标签来实现。

除了校验，Kubernetes 1.34 进入 Beta 并在 1.35+ 成为新趋势的 `MutatingAdmissionPolicy`，进一步把「无外部状态依赖的对象默认值注入和标签补齐」也搬进了进程内。

与传统 Mutating Webhook 必须自己拼写脆弱的 JSON 字节流不同，`MutatingAdmissionPolicy` 支持两种截然不同的变更模式：一种是更安全、基于 Server-Side Apply 合并语义的 `ApplyConfiguration`（用 `Object{...}` 声明式构造局部结构树），另一种是面向数组追加或特殊 Key 转义的 `JSONPatch`（支持用 `jsonpatch.escapeKey` 处理斜杠标签）。比如下面这段配置，就能在零网络调用的微秒延迟内，为所有新建 Pod 自动补上默认的非特权安全上下文并注入平台环境标签：

```yaml
apiVersion: admissionregistration.k8s.io/v1beta1
kind: MutatingAdmissionPolicy
metadata:
  name: inject-default-pod-hardening
spec:
  matchConstraints:
    resourceRules:
    - apiGroups: [""]
      apiVersions: ["v1"]
      operations: ["CREATE"]
      resources: ["pods"]
  matchConditions:
  - name: only-if-missing-run-as-non-root
    expression: "!has(object.spec.securityContext) || !has(object.spec.securityContext.runAsNonRoot)"
  mutations:
  - patchType: ApplyConfiguration
    applyConfiguration:
      expression: >
        Object{
          metadata: Object.metadata{
            labels: Object.metadata.labels{
              "platform.io/hardened": "true"
            }
          },
          spec: Object.spec{
            securityContext: Object.spec.securityContext{
              runAsNonRoot: true
            }
          }
        }
```

配置好策略体之后，还需要配上一份 `MutatingAdmissionPolicyBinding` 来绑定生效的命名空间范围。另外，当你需要修改带有斜杠域名或波浪号的标签键，或者往切片数组末尾追加容器与环境变量时， `ApplyConfiguration` 的静态字段映射表达起来比较吃力，这时就可以把 `patchType` 切换成 `JSONPatch`，并借助 CEL 内置的 `jsonpatch.escapeKey` 辅助函数避免路径转义出错：

```yaml
apiVersion: admissionregistration.k8s.io/v1beta1
kind: MutatingAdmissionPolicyBinding
metadata:
  name: inject-default-pod-hardening-prod
spec:
  policyName: inject-default-pod-hardening
  matchResources:
    namespaceSelector:
      matchLabels:
        hardening: auto
```

```yaml
# 当需要追加带斜杠的标签键时，可采用 JSONPatch 模式与 escapeKey
mutations:
- patchType: JSONPatch
  jsonPatch:
    expression: >
      [
        JSONPatch{
          op: "add",
          path: "/metadata/labels/" + jsonpatch.escapeKey("security.example.com/tier"),
          value: "restricted"
        }
      ]
```

因为底层复用了 Server-Side Apply 的合并逻辑，前面那段 `ApplyConfiguration` 只会安全地把 `platform.io/hardened` 和 `runAsNonRoot: true` 合并进 Pod，绝不会像写得粗糙的 `JSONPatch` 那样因为父节点 `labels` 或 `securityContext` 原本不存在而报错崩溃，也不会误覆盖用户原本已经写好的其他标签；而下面那段 `JSONPatch` 则在遇到带斜杠域名或需要精确数组索引操作时补齐了最后一环灵活性。同时由于整段表达式都在 API Server 的 Mutating 准入阶段直接完成，因此后续阶段里的 `PodSecurity` 校验或 `ValidatingAdmissionPolicy` 能够立刻看到修改后的最终安全上下文，彻底消除了上一节提到过的跨阶段漏检盲区。唯一需要注意的是，Mutating 阶段可能因为 `reinvocationPolicy` 多次重入，因此无论是 `ApplyConfiguration` 还是 `JSONPatch`，你的 CEL 改写表达式都必须写成幂等的。

看到这里，你可能会顺理成章地问一句：既然原生的 CEL 准入策略既快又不会死锁，是不是意味着 Gatekeeper、Kyverno 和手写 Admission Webhook 都可以彻底退休了？

答案是否定的。任何抽象都有它清晰的边界，**CEL 把网络和证书依赖搬出写路径的代价，就是主动放弃了任意图灵完备计算与跨资源实时查询能力**。我把原生 CEL 策略、自研 Webhook 以及第三方策略引擎的核心取舍整理成了下面这张对照表，方便你在项目选型时直接套用。

| 评估维度 | 原生 CEL 策略（VAP / MAP） | 自研 Admission Webhook | 第三方策略引擎（Gatekeeper / Kyverno） |
| :--- | :--- | :--- | :--- |
| 执行位置与开销 | API Server 进程内，微秒到亚毫秒级 | 集群内独立 HTTPS 服务，毫秒到数十毫秒 | 本身仍是 Webhook 架构，带额外组件与 CRD |
| 自愈与雪崩风险 | 无网络与证书依赖，不会产生控制面自锁 | 依赖副本、Endpoint、TLS 与命名空间排除 | 与 Webhook 风险同级，且依赖自身控制面组件 |
| 数据访问范围 | 仅限当前请求对象、`oldObject`、`namespaceObject`、绑定参数及 `authorizer` 鉴权 | 可查询集群内任意资源，可调用外部镜像仓库、CMDB 与 KMS | 可同步缓存集群内其他资源实现跨资源校验 |
| 扩展与治理能力 | 不支持创建关联副产品资源，不内置合规报表视图 | 可执行复杂签名验签或联动外部工单（需严控副作用） | 支持生成配套资源（如 NetworkPolicy）与统一 `PolicyReport` |
| 适用场景界定 | 字段必填、标签规范、镜像前缀、不可变约束、简单默认值注入 | 镜像 Cosign 验签、外部计费配额校验、复杂 Sidecar 注入 | 几十条跨集群统一治理、需要集中审计报告或自动生成资源 |

具体来说，当你遇到两类硬需求时，CEL 是无能为力的：第一类是跨外部状态或跨任意资源的动态查验，例如「检查 Pod 声明的镜像是不是刚通过了外部安全扫描平台签名」或者「在创建 Ingress 时检查全集群其他命名空间下有没有人已经抢占了相同的域名 Host」，CEL 表达式出于确定性与性能保护无法在求值时随意发起网络请求或全量扫描集群对象，这类场景依然必须依赖 Webhook 或带缓存的策略引擎（不过 CEL 确实内置了 `authorizer` 鉴权上下文和 `namespaceObject` 对象，已经足够完成诸如「检查调用者是否拥有某个特殊子资源的额外权限」或「读取当前命名空间标签做校验」这类轻量上下文判断，比如 `authorizer.group('').resource('pods').subresource('exec').check('create').allowed()`）；第二类是防计算爆炸的运行期代价上限（Cost Budget），API Server 会在编译和运行时为每一条 CEL 表达式估算抽象语法树的计算开销，一旦你在嵌套几十层的大 CRD 上写出多层循环遍历再拼字符串，就会直接触发代价越界报错。

这也就意味着，**在现代 Kubernetes 控制面架构里，原生 CEL 策略正在把简单合规检查和轻量默认值变更从外部网络彻底收编回进程内部**。这里也顺便分享一个在生产可观测性排查里极易用混的信号区分：当你收到准入拒绝报错时，千万别把「CEL 策略本身写错了」当成「业务对象违规」。在 `kube-apiserver` 暴露的 Prometheus 指标 `apiserver_validating_admission_policy_check_total` 中，除了记录 `policy`、`policy_binding` 和 `enforcement_action` 之外，还单独带了 `error_type` 标签——如果业务侧在策略刚上线时突然成片报错，而指标里的 `error_type` 指向表达式求值异常（比如空指针访问了未判空的 `has(object.spec.volumes)`），那说明锅在策略作者漏写了前置 `has()` 判空检查，而不是业务 YAML 不合规。

因此在现代生产集群中，最合理的架构分层非常清晰：**单对象或单参数内的校验一律下沉原生 `ValidatingAdmissionPolicy`，轻量默认值注入交给 `MutatingAdmissionPolicy`**，只把必须查外部系统、验签名或生成衍生资源的少数重策略留在 Webhook 或策略引擎里。写路径上每拿掉一个进程外红节点，集群离全站雪崩就远了一分。

## 总结

在今天这篇文章中，我为你详细讲解了 Kubernetes API Server 安全与准入体系的三道门卫及其从外部 Webhook 向进程内原生 CEL 策略演进的完整原理。

回顾整条安全链条，其实每一道门卫都守着一条不容混淆的职责边界：第一道认证链靠 X.509 客户端证书的不可吊销与 CSR 轮换机制、绑定 Pod UID 与受众的短时效 `BoundServiceAccountTokenVolume` 以及 OIDC 结构化配置来回答「你是谁」，用短路语义与 `system:anonymous` 匿名回落把凭证问题收敛在 `401`；第二道授权链以纯白名单加法的 RBAC 和实时追踪节点资源引用拓扑图的 `Node` 授权器来回答「你能做什么」，配合 `NodeRestriction` 准入插件守住 `403` 防线，同时必须借助 `kubectl auth can-i` 和审计基线盯紧 `escalate`、`bind`、`impersonate`、`create pods` 与 `aggregationRule` 标签注入这几条隐蔽的等价提权面；第三道准入控制则用「先 Mutating 串行改写 → 再 Schema 校验 → 后 Validating 并行校验」的两阶段管线来把关「对象内容是否合规」，通过命名空间排除与合理的 `failurePolicy` 彻底切断外部 Webhook 的自愈死锁回路，并借助现代 Kubernetes 原生的 `ValidatingAdmissionPolicy` 与 `MutatingAdmissionPolicy` 把大量高频合规校验与默认值合并搬回 API Server 进程内部，在保留边界意识的前提下换取微秒级延迟与零外部依赖的高可用保障。

而在下一篇文章中，当一个请求终于顺利闯过这三道门卫、带着合法的数据穿过准入控制到达存储层之后，我们将进一步掀开底盘，深入剖析 [[云原生/Kubernetes核心原理与架构/07 状态存储与乐观并发——Kubernetes 如何使用 etcd、ResourceVersion 与 Watch Cache|状态存储与乐观并发]]，看一看 API Server 究竟是如何借助 etcd、`resourceVersion` 乐观并发控制与内存里的 `Watch Cache` 支撑起万级规模集群高并发读写的。

## 参考资料

1. Kubernetes Documentation, *Controlling Access to the Kubernetes API*: https://kubernetes.io/docs/concepts/security/controlling-access/
2. Kubernetes Documentation, *Authenticating* & *Structured Authentication Configuration*: https://kubernetes.io/docs/reference/access-authn-authz/authentication/
3. Kubernetes Documentation, *Using RBAC Authorization* & *Node Authorization*: https://kubernetes.io/docs/reference/access-authn-authz/rbac/
4. Kubernetes Documentation, *Dynamic Admission Control*: https://kubernetes.io/docs/reference/access-authn-authz/extensible-admission-controllers/
5. Kubernetes Documentation, *Validating Admission Policy*: https://kubernetes.io/docs/reference/access-authn-authz/validating-admission-policy/
6. Kubernetes Documentation, *Mutating Admission Policy*: https://kubernetes.io/docs/reference/access-authn-authz/mutating-admission-policy/
7. Kubernetes Enhancement Proposal KEP-3488, *CEL for Admission Control*: https://github.com/kubernetes/enhancements/tree/master/keps/sig-api-machinery/3488-cel-admission-control
8. Kubernetes Enhancement Proposal KEP-3962, *Mutating Admission Policies*: https://github.com/kubernetes/enhancements/tree/master/keps/sig-api-machinery/3962-mutating-admission-policies
