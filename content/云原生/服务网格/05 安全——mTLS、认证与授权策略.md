---
title: "05 安全——mTLS、认证与授权策略"
date: 2026-12-16
tags: [云原生, 服务网格, Istio, 安全, 故障排查]
keywords: [mTLS, SPIFFE, SDS, PeerAuthentication, RequestAuthentication, AuthorizationPolicy, JWT, 零信任, istiod CA]
aliases: [Istio安全与mTLS零信任, SPIFFE与AuthorizationPolicy]
---

# 05 安全——mTLS、认证与授权策略

**摘要：**

在服务网格帮我们打通了流量切分、重试与故障注入之后，摆在平台团队面前最沉重的一张考卷就是零信任安全防线。本文沿着「城墙模型与 NetworkPolicy 为何扛不住零信任 → SPIFFE 身份、SDS 短证书自动轮换与跨信任域联邦 → PeerAuthentication 双轨平滑迁移到 STRICT → RequestAuthentication 与 AuthorizationPolicy 三层评估、路径规范化与 ext_authz 权衡 → 五个生产翻车反例」这条因果主线展开。我们先还原容器 IP 频繁漂移与东西向明文横向渗透如何击穿传统机房防火墙，厘清 `NetworkPolicy` 停留在四层地址分段的能力天花板；随后扒开 `spiffe://<trust-domain>/ns/<ns>/sa/<sa>` 嵌入 X.509 证书 SAN 字段的身份建模，用 `istioctl proxy-config secret` 实证 `istio-agent` 如何在 Pod 内生成不落盘私钥、借 ServiceAccount 令牌向 `istiod` CA 申请默认 24 小时短证书并通过 SDS UDS 无感热替换，进而拆解多信任域 Trust Bundle 联邦与四步双根重叠轮换；接着深入 Envoy `:15006` 入站 `tls_inspector` 分支与四阶段 `STRICT` 迁移，详解 `CUSTOM → DENY → ALLOW` 短路求值状态机、路径规范化与转义斜杠绕过防御、`ext_authz` 对接 OPA/OIDC 时的 gRPC 与 HTTP 检查链及 `failOpen` 故障权衡，最后给出五个高频翻车反例与按错误码定域的定位命令清单。

## 城墙模型的坍塌：为什么内网 IP 白名单和 NetworkPolicy 扛不住零信任

今天我和你分享的主题是：在容器 IP 随时漂移、微服务横向调用极其频繁的云原生集群里，Istio 究竟是靠什么样的工作负载身份体系、mTLS 双向加密以及三层策略协作，把「零信任安全」做到业务代码零感知落地的。

在上一篇文章 [[云原生/服务网格/04 流量管理——VirtualService、DestinationRule与灰度发布|04 流量管理]] 中，我们已经弄明白如何用 `VirtualService` 和 `DestinationRule` 精确指挥集群里的每一笔 HTTP 流量去往哪个版本、设置多少超时与重试。

不过，流量能顺利通达固然是好事，可一旦站到安全审计和防渗透的视角再看一眼，你会立刻发现一个让人脊背发凉的事实：在传统的 Kubernetes 集群内部，成百上千个微服务 Pod 之间的调用默认全都是明文裸奔的，而且只要你拿到了目标服务的 ClusterIP 或 Pod IP，几乎没有任何机制去追问「发来这笔请求的究竟是谁」。

在虚拟机和物理机主导的传统企业机房年代，大家解决内网安全靠的是一套流传几十年的经典架构，叫作「城墙模型」（Castle-and-Moat）。

城墙模型背后的核心假设简单到极致：机房出口防火墙之外的互联网是不可信任的危险世界，而一旦穿过边界防火墙走进内网网段，里面的机器彼此之间就默认是「自己人」，数据库端口可以对内网网段直接开放白名单，服务间 RPC 可以用明文 HTTP 畅通无阻。

可是，这套运行了二三十年的城墙模型一旦搬进 Kubernetes 云原生集群，立刻就会在三个地方四处漏水。

第一处漏水，是容器网络的 IP 地址本身彻底丧失了稳定性。在一个日均发版上百次的集群里，业务 Pod 随时可能因为滚动更新、节点 OOM 驱逐或者 HPA 自动扩缩容而被销毁重建，刚才还属于 `orders` 服务的 `10.244.3.18` 这个 IP 地址，十分钟之后可能就被 CNI 插件重新分配给了边缘的一个无状态爬虫 Pod；把安全信任押注在随时漂移的 IP 白名单上，就像按昨天的座位号给今天的员工发门禁一样荒谬。

第二处漏水，是边界失守后的内网横向渗透（Lateral Movement）。现实世界里的云上安全事件很少是攻击者正面砸碎了入口防火墙，绝大多数剧本都是边缘某个带调试接口的 Pod 被打穿，或者上游供应链里混入了一只带漏洞的第三方开源镜像——攻击者一旦在这个边缘 Pod 里拿到 Shell，他就合法地站在了「城墙内部」，紧接着就可以沿着明文网络扫描全集群的内网服务和数据库端口，从容拖库。

第三处漏水，则是很多团队在引入 Kubernetes 原生 `NetworkPolicy` 之后依然留下的能力盲区。

我们在前面讲述 [[云原生/Kubernetes核心原理与架构/15 Kubernetes 网络模型与 CNI 跨主机通信——从 Flannel、Calico 到 Cilium eBPF|Kubernetes 网络模型与 CNI]] 时公道地评估过 `NetworkPolicy`：借助 Calico 或 Cilium 这样的 CNI 插件，`NetworkPolicy` 确实能按 Pod 标签和网段非常干脆地划出「只允许带 `app=frontend` 标签的 Pod 访问 `mysql` 的 `3306` 端口」这样的四层隔离墙。

但你必须看清 `NetworkPolicy` 的三道结构性边界：首先，它看的是 Pod IP 和端口而不是密码学身份，Pod 标签只是写在 API Server 元数据里的声明，一旦某个受感染的命名空间被人起了一只伪造标签的 Pod，流控边界立刻形同虚设；其次，绝大多数基于 iptables 或 eBPF 的 `NetworkPolicy` 仅做包过滤，完全不提供任何链路加密，同宿主机乃至跨机房抓包依然能直接读出明文载荷；最后，它停留在 L3/L4 视野，根本分不清 `GET /api/orders` 查询请求和 `DELETE /api/orders/all` 删库请求，更看不懂终端用户的 JWT 令牌权限。

| 对比维度 | Kubernetes NetworkPolicy | 服务网格安全层（Istio） |
| :--- | :--- | :--- |
| 信任判断依据 | 三层/四层 IP 地址、网段与端口 | 嵌入 X.509 证书的 SPIFFE 密码学工作负载身份 |
| 传输链路加密 | 不提供（除非底层 CNI 额外开启节点隧道加密） | Sidecar 间默认全覆盖 mTLS 双向加密 |
| 应用层条件粒度 | 无七层语义感知 | 支持 HTTP 路径、方法、Header 与 JWT 声明精细授权 |
| 身份伪造门槛 | 若有建 Pod 权限，打上同名标签即可试探 | 必须持有与节点 ServiceAccount 绑定的 CA 签发私钥 |
| 典型协作定位 | 负责网络平面粗粒度分段的第一道减法 | 负责身份认证、链路加密与七层最小权限授权 |

正因如此，**零信任（Zero Trust）架构的核心并不是把外围防火墙砌得更高，而是彻底推翻「内网默认可信」的前提，迫使每一次跨服务调用都必须现场回答你是谁、链路是否可信以及是否有权调用。**

说到这里，你可能会倒吸一口凉气：要求集群里几十上百个微服务每一跳都做双向证书互验、密钥定期轮换和细粒度鉴权，如果让每个业务团队自己在 Java、Go、Python 代码里集成一套 TLS 库和认证框架，研发和运维成本岂不是直接原地爆炸？

没错，在没有服务网格之前，绝大多数团队正是被这笔高昂的改造成本劝退的。而 Sidecar 模式之所以能成为零信任在云原生时代落地的最佳载体，核心经济学逻辑就在于把这笔原本随服务数量线性膨胀的改造成本彻底剥离了出来——既然每个业务 Pod 进出的全部流量都已经通过共享 Network Namespace 被 Envoy 代理接管，那么只要把身份签发、证书热换、mTLS 握手和七层鉴权统统装进 Envoy 里，业务代码一行不用改，新服务一经注入就自动获得全套零信任防护。

## 不可伪造的电子工牌：SPIFFE 身份标准、istiod CA 与 SDS 无感轮换

既然不能用随时漂移的 IP 地址当身份，那么在一个庞大的 Kubernetes 集群里，我们究竟该给工作负载发一个什么样的「名字」，又该靠什么机制证明「它真的是它自己」呢？

先来推演一下候选者名单：Pod 名称不行，因为 Deployment 每次滚动更新后缀随机字符串都会彻底换掉；Deployment 名称也不完全合适，因为有些跨版本灰度的副本集或独立 StatefulSet 需要共享同一套权限边界。真正理想的身份标识必须同时满足三个条件：第一是跨重启和扩缩容保持稳定，第二是能够通过密码学手段防伪验证，第三是恰好对齐集群原有的权限管理粒度。

不妨把工作负载身份想象成大公司员工胸前挂着的电子工牌：门禁系统认的不是你今天临时坐的工位号（对应 Pod IP，随时换），也不是你今天穿的衣服，而是印在带加密芯片工牌里的「部门加岗位编号」——只要你的岗位没变，无论你换到哪间工位办公，芯片刷卡永远好使。

在 Kubernetes 的原生资源模型里，天然对应「部门加岗位」这一稳定权责边界的对象，正是 Namespace（命名空间）加上 ServiceAccount（服务账号）。而 CNCF 社区主导制定的 SPIFFE（Secure Production Identity Framework For Everyone）标准，更是把这种身份统一固化成了一串全局唯一的 URI 字符串：

```text
spiffe://<trust-domain>/ns/<namespace>/sa/<service-account>
```

比如生产命名空间 `prod` 下使用 `orders` 服务账号运行的订单微服务，它的全局唯一 SPIFFE ID 就是 `spiffe://cluster.local/ns/prod/sa/orders`。这里的 `trust-domain`（默认 `cluster.local`）划定了整座网格信任体系的最高根域边界，同一个 Deployment 下的 `v1`、`v2` 甚至扩缩容出来的几百个 Pod 副本只要绑定同一个 ServiceAccount，就共享同一张标准身份。

更巧妙的是，SPIFFE 并没有另起炉灶发明一套私有证书格式，而是直接把这串 URI 塞进了工业界最成熟的 X.509 数字证书的 SAN（Subject Alternative Name）扩展字段中。这样一来，「校验对端是谁」就无缝退化成了标准 TLS 握手里的公钥密码学验签。

我们可以直接用 `istioctl proxy-config secret` 命令查看一个运行中的 Pod 边车代理当前握在手里的真实证书状态：

```bash
$ istioctl proxy-config secret orders-v1-7c6f8b9d5-k4m2p -n prod
RESOURCE NAME     TYPE           STATUS     VALID CERT     SERIAL NUMBER                        NOT AFTER                NOT BEFORE
default           Cert Chain     ACTIVE     true           4a81f2c903e7b11284901234abcd5678     2026-12-17T10:15:30Z     2026-12-16T10:13:30Z
ROOTCA            CA             ACTIVE     true           10293847561029384756102938475610     2036-12-13T10:00:00Z     2026-12-16T10:00:00Z
```

把目光停在上面输出里的两行资源：`default` 代表当前这只 Envoy 自己的工作负载叶证书和私钥链，而 `ROOTCA` 则是整个集群用于互验对端证书真伪的根证书锚点。如果你进一步加上 `-o json` 并把 Base64 解码后送给 `openssl x509 -text -noout`，就能亲眼在证书正文里看到那行决定生死的字段：`X509v3 Subject Alternative Name: URI:spiffe://cluster.local/ns/prod/sa/orders`，以及 `NOT BEFORE` 到 `NOT AFTER` 之间刚好只有 `24 小时` 的超短有效期。

现在，整套身份机制最核心的工程问题来了：一个 Pod 刚刚被调度到某台节点上拉起，控制面 `istiod` 凭什么相信这个 Pod 真的属于 `prod/sa/orders`，又是怎么做到「私钥全程不出容器、甚至不落盘，还能每 12 小时自动无感完成一次证书轮换」的呢？

这背后靠的是 Kubernetes 原生 Projected Volume 令牌机制、`istio-agent` 本地密钥生成以及 Envoy SDS（Secret Discovery Service）协议的严密接力。我们沿着时间轴把这六步交互一步步走完：

第一步，当 `kubelet` 在节点上创建这个业务 Pod 时，Istio 的 Sidecar 注入模板早已经在 Pod Spec 里挂载了一个名为 `istio-token` 的 Projected ServiceAccount Token 卷（具体原理可结合 [[云原生/Kubernetes核心原理与架构/12 配置与密文管理——ConfigMap、Secret、Projected Volume 与热更新机制|配置与密文管理]] 对照理解）。与早期永不过期的明文 Secret 令牌不同，这个投影令牌是 `kubelet` 动态向 API Server 申请的短时效受众限定 JWT（`audience: istio-ca`），挂载在容器内的 `/var/run/secrets/tokens/istio-token` 路径下；与此同时，每个命名空间里由 `istiod` 自动同步维护的 `istio-ca-root-cert` ConfigMap 也会被只读挂载进容器，作为信任锚点。

第二步，当 `istio-proxy` 容器启动时，里面跑在 Envoy 前面的 `istio-agent`（二进制名为 `pilot-agent`）会在容器本地的内存空间里自己生成一对全新的 RSA 或 ECDSA 公私钥。请你务必记住这一点：这把代表工作负载真身的私钥从诞生那一刻起，就绝不写入宿主机的磁盘文件，也绝不通过网络发往任何外部组件，哪怕控制面 `istiod` 自己也永远碰不到任何 Pod 的私钥。

第三步，`istio-agent` 用刚刚生成的本地公钥构造一份包含 `spiffe://cluster.local/ns/prod/sa/orders` 身份诉求的 PKCS#10 CSR（Certificate Signing Request，证书签名请求），然后连同 `/var/run/secrets/tokens/istio-token` 里的 JWT 凭证一起，通过 TLS 加密通道发往 `istiod` 的 `:15012` 端口请求签发证书。

第四步，`istiod` 内部集成的 CA 签发引擎收到这份请求后，绝不轻信客户端自己填的 SPIFFE 名字，而是立刻拿着随请求附带过来的 Kubernetes SA 令牌去调用 `kube-apiserver` 的 `TokenReview` 接口做权威核身（参见 [[云原生/Kubernetes核心原理与架构/06 API Server 安全与准入防线——认证、RBAC 授权、Webhook 与 CEL 策略|API Server 安全与准入防线]]）。只有当 `kube-apiserver` 明确回复「这枚令牌合法有效、确实归属于 `prod` 命名空间的 `orders` ServiceAccount」，`istiod` CA 才会放心动用自己的 CA 签发私钥，为这枚 CSR 签出一张有效期默认为 `24 小时`（由 `SECRET_TTL` 控制）的 X.509 证书并原路返回给 `istio-agent`。

第五步，拿到签好名的工作负载证书后，`istio-agent` 并不把它存盘让 Envoy 去扫文件，而是自己在容器内部起了一个只监听本地 Unix Domain Socket（默认路径为 `./etc/istio/proxy/SDS`）的本地 SDS 服务端。驻留在同一只容器里的 Envoy 进程则作为 SDS 客户端，通过这个纯粹走内存级本机进程间通信的 UDS 管道，一口气拉走 `default`（公钥证书链 + 本地私钥）与 `ROOTCA` 根证书直接装进自己的内存 TLS 上下文里。

第六步，也是最优雅的自动轮换闭环：`istio-agent` 会在内存里持续盯着当前证书的剩余寿命，一旦时间走过 `SECRET_GRACE_PERIOD_RATIO`（Istio 默认值为 `0.5`，外加默认 `0.01` 的随机抖动 `SECRET_GRACE_PERIOD_RATIO_JITTER` 防止全集群 Pod 齐刷刷在同一秒挤爆控制面），也就是大约在第 `12 小时` 左右，`istio-agent` 就会悄悄在后台再生成一把新密钥、自动走一遍 CSR 续签拿到新证书，然后通过 SDS 管道推送给 Envoy。正如我在第 03 篇讲配置快照热更新时拆解的那样，Envoy 收到新版 SDS 证书后直接原地热替换内存里的 TLS 上下文，后续新建握手立刻出示新证书，正在传输数据的存量长连接一毫秒都不会中断。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant KL as "kubelet"
    participant AGENT as "istio-agent (pilot-agent)<br/>本地 SDS 服务端"
    participant ENV as "Envoy 数据面<br/>SDS 客户端"
    participant CA as "istiod 内置 CA<br/>(:15012)"
    participant API as "kube-apiserver<br/>(TokenReview)"

    KL->>AGENT: "1. 挂载 Projected SA Token<br/>(/var/run/secrets/tokens/istio-token)"
    Note over AGENT: "2. 本地内存中生成公私钥对<br/>私钥绝不出 Pod 也不落盘"
    AGENT->>CA: "3. 发送 PKCS#10 CSR + SA JWT Token"
    CA->>API: "4. 调用 TokenReview 核验工作负载真身"
    API-->>CA: "5. 确认归属 prod/sa/orders"
    CA-->>AGENT: "6. 签发 24h 短有效期 X.509 证书（含 SPIFFE SAN）"
    AGENT-->>ENV: "7. 经本地 UDS (./etc/istio/proxy/SDS) 热下发私钥与证书"
    Note over AGENT,ENV: "8. 约 12 小时后（SECRET_GRACE_PERIOD_RATIO=0.5）自动重复 2–7 无感轮换"
```

图 1 Istio 基于 Projected Token、istiod CA 与 Envoy SDS UDS 接口实现私钥不出容器及无感证书轮换的完整时序

从上图中不难看出，这套机制用一种近乎「物理定律」的方式，解决了传统 PKI 体系最头疼的两大顽疾。

第一个顽疾是「私钥泄露窗口与证书吊销列表（CRL）难题」。在传统企业内部，证书有效期动辄一年甚至三年，一旦某台服务器被攻陷、证书私钥泄露，管理员只能拼命更新全网各处缓存的 CRL 吊销列表或 OCSP 响应，可只要有一个节点缓存没及时刷新，攻击者就能一直拿着旧证书冒充下去；而在 Istio 里，工作负载证书有效期被狠心压缩到了 `24 小时`，只要把被攻陷 Pod 对应的 ServiceAccount 权限冻结或停掉它的 CSR 续签，这张被盗证书最多再活一天就会彻底过期作废，**用短生命周期配合自动轮换直接替代了高延迟且难以同步的全局吊销列表**。

第二个则是必须严肃对待的两条控制面边界：第一条边界是 `trust-domain` 的不可变性——如果你在多集群架构下需要跨集群直连互信，要么让多个集群共用同一套根 CA 和同一 `trust-domain`（此时两个集群同名命名空间下的同名 ServiceAccount 会拥有相同的 SPIFFE ID，必须靠命名规范避免跨集群身份撞车），要么各自独立使用不同的 `trust-domain` 并通过联邦配置交换根证书；一旦集群已经上线运行，强行修改 `trust-domain` 会导致全网新旧证书信任域断裂。第二条边界则是我们在 [[云原生/服务网格/02 Istio架构——控制面与数据面的职责分离|02 Istio架构]] 里特别拉响过的警报——正因为证书默认只有 `24 小时` 寿命，一旦 `istiod` 控制面因为故障失联，虽然前十几个小时业务流量风平浪静，可一旦越过 `24 小时` 悬崖，全网证书批量到期无法续签就会引发雪崩断流，因此监控面板里必须把证书剩余有效时间与 `istiod` CSR 签发失败率摆在最高优先级。

顺着刚才提到的多集群话题，我们有必要把跨集群多信任域（Trust Domain）联邦与根证书轮换这两道线上最容易炸雷的工程边界彻底拆开。

在真实的企业级多集群拓扑里，不同业务线、不同云厂商或者隔离合规域往往各自运行独立的控制面和根 CA，比如交易域使用 `trustDomain: trade.corp.internal`，数据域使用 `trustDomain: data.corp.internal`。两套集群绝不能为了互通而把同一把根 CA 私钥到处复制分发，因为一旦任意一个低敏集群的 `istiod` 节点失陷，整张公司级信任网都会瞬间坍塌。

SPIFFE 体系给出的正统解法，是交换只包含公钥的信任包（Trust Bundle），而非私钥。两套集群各自保管好自己的签发私钥，仅将对方的根 CA 公钥证书（`root-cert.pem`）合并进本地集群的信任锚点里，并通过 `istio-system` 命名空间下名为 `cacerts` 的标准 Secret 注入 `istiod`（该 Secret 固定包含 `ca-cert.pem` 中间签发证书、`ca-key.pem` 中间私钥、`cert-chain.pem` 证书链与 `root-cert.pem` 合并根证书四个键）。如果集群接入了独立的 SPIRE 联邦服务，也可以让两侧的 SPIRE Server 定时经由联邦端点自动拉取并刷新彼此的 Trust Bundle，免去手工分发公钥证书的漂移风险。

与此同时，当你需要把既有集群平滑迁往新的 `trustDomain` 或者兼容历史调用方时，还需要在 `MeshConfig` 中显式声明 `trustDomainAliases`，让控制面在编译 `AuthorizationPolicy` 时把新旧两个信任域视为等价别名，避免迁移窗口期里因前缀不一致大面积误杀流量：

```yaml
apiVersion: install.istio.io/v1alpha1
kind: IstioOperator
spec:
  meshConfig:
    trustDomain: trade.corp.internal
    trustDomainAliases:
    - cluster.local
```

在上面这份配置里，`istiod` 签发新工作负载证书时会统一写入 `spiffe://trade.corp.internal/...`，但在生成服务端 Envoy RBAC 规则时，凡是原本匹配 `cluster.local/ns/prod/sa/gateway` 的授权条目，控制面都会自动扩展为同时认可新域与别名域。需要注意的是，`trustDomainAliases` 只解决过渡期的授权策略兼容，并不能替代根证书公钥交换；对端 Envoy 想要通过 mTLS 握手，手里的 `ROOTCA` 依然必须同时涵盖新旧两套根 CA 的公钥。

接下来再看一个更凶险的操作——线上集群的根证书轮换（Root CA Rotation）。很多团队习惯性地以为只要用新生成的 `cacerts` Secret 直接覆盖旧 Secret、再重启一下 `istiod` 就算完成轮换了，结果往往在十秒之内就触发全集群 mTLS 握手雪崩：新重启的 Pod 已经换上了 Root-B 签发的叶证书且只信任 Root-B，而尚未轮换的存量 Pod 依然攥着 Root-A 签发的叶证书且只信任 Root-A，两端连一次握手都谈不拢。

因此，**根证书轮换必须严格执行「双根并存、切换签发、等待收敛、摘除旧根」的四步重叠窗口，绝不能单步直接覆盖 `root-cert.pem`。**

具体落地步骤可以按下面这条核对清单推进，每一步都必须靠数据验证通过后再进入下一步：

```bash
# 1. 将新旧两套根 CA 公钥拼接为合并根文件，保持签发私钥仍是旧 CA，先注入 cacerts 并滚动重启 istiod
$ cat new-root-cert.pem old-root-cert.pem > combined-root-cert.pem
$ kubectl create secret generic cacerts -n istio-system \
  --from-file=ca-cert.pem=old-ca-cert.pem \
  --from-file=ca-key.pem=old-ca-key.pem \
  --from-file=root-cert.pem=combined-root-cert.pem \
  --from-file=cert-chain.pem=old-cert-chain.pem \
  --dry-run=client -o yaml | kubectl apply -f -

# 2. 确认目标命名空间的 istio-ca-root-cert 与代表性 Pod 的 SDS ROOTCA 均已包含双根后再切换签发者
$ istioctl proxy-config secret orders-v1-7c6f8b9d5-k4m2p -n prod -o json | grep -c "CERTIFICATE"
```

在第一步执行完毕后，控制面会自动将拼接后的 `combined-root-cert.pem` 刷新到每个命名空间的 `istio-ca-root-cert` ConfigMap，并通过 SDS 把双根推送进所有存活 Envoy 的内存上下文里；你需要等待足够长的传播时间，并用上面第二条命令确认抽样 Pod 的 `ROOTCA` 确实已经囊括了两张根证书。直到这一刻，才允许执行第二步：把 `cacerts` 里的 `ca-cert.pem`、`ca-key.pem` 与 `cert-chain.pem` 替换为新 CA，但依然保留合并后的 `combined-root-cert.pem`，随后重启 `istiod`。

进入第三步后，由于新老根证书同时被全网信任，接下来你需要等待超过一个完整的叶证书 TTL（默认 `24 小时`，或者分批温和重启旧工作负载加速换证），让全集群所有 Envoy 都完成向新 CA 的 CSR 续签；只有当巡检脚本确认全网已无任何 Pod 继续持有旧根签发的叶证书时，才能在第四步把 `old-root-cert.pem` 从 `root-cert.pem` 中安全摘除。整个过程里还要格外盯紧两处边界：第一是各节点和跨集群的 NTP 时钟必须严格对齐，避免证书 `notBefore` 尚未生效；第二是若集群启用了 `istio-ca-root-cert` 自动同步且挂载在文件系统的老旧进程只读启动快照，务必核验这些客户端是否支持动态重载根证书，否则即使控制面切换成功，它们也会在摘除旧根那一刻突然断连。

## 从明文双轨到全量加密：mTLS 握手原理与 PeerAuthentication 灰度迁移

手里握住了不可伪造的 SPIFFE 电子工牌之后，接下来我们就来看服务网格是怎么把这张工牌真正用在每一次跨 Pod 网络连接上的——这正是 mTLS（Mutual TLS，双向传输层安全协议）登场的舞台。

很多人天天把 TLS 和 mTLS 挂在嘴边，却很容易漏掉这一字之差背后在握手协议上的决定性变化。

平时我们用浏览器访问一个 HTTPS 网站时走的是单向 TLS：服务端会向浏览器出示数字证书，浏览器校验证书确实归属于目标域名、确认自己没有连进钓鱼网站，但反过来服务器对「坐在浏览器背后的是谁」却一无所知。而微服务之间的双向认证 mTLS，则要求在建立连接的 TLS 握手阶段**通信双方必须互相出示并校验对方的 SPIFFE 证书**——客户端 Envoy 要确认「对面真是我调用的 `orders` 服务」，服务端 Envoy 也要验明「打过来的确实是 `frontend` 服务」，任何拿不出有效 CA 签名证书的连接在握手阶段就会被直接弹回，压根没有机会触碰到后面的七层 HTTP 路由。

具体到数据包穿行在两个 Pod 之间的真实路径时，整场握手和加解密动作对业务容器来说完全是一场隐身魔术：业务容器 `frontend` 依然像往常一样往自己的出向 TCP 套接字写明文 HTTP 请求；流量被 Pod 内的 `iptables` 规则拦截进本机客户端 Envoy 的 `:15001` 出站端口后，客户端 Envoy 自动向上游目标 `orders` 发起双向 mTLS 握手（并在 TLS 扩展 ALPN 里协商注入 `istio`、`istio-peer-exchange` 等网格专属协议标识），把明文数据包锁进加密隧道送出 Pod 网卡；等到密文穿过宿主机和底层 CNI 网络抵达 `orders` Pod 的 `:15006` 入站端口时，服务端 Envoy 验证完对端证书、完成解密还原出原始明文 HTTP 请求，再通过 Pod 本地回环接口交给业务容器。你可以把两端的 Sidecar 想象成一对互验过暗号的装甲车押运员：两边业务应用在各自车厢里依然用日常普通话沟通，可只要货物一踏出 Pod 边界走进公共网络，全程都在密不透风的防弹装甲车厢里穿行。

在 Istio 的声明式 API 体系里，控制「服务端到底允不允许明文、是否强制要求 mTLS」的核心对象，就是 `PeerAuthentication`（API 组为 `security.istio.io/v1`）。

这份对象提供了四种含义递进的模式，而且支持从全网格到端口的四级覆盖：

- `PERMISSIVE`（宽容双轨模式）：服务端既接受加密的 mTLS 流量，也放行未加密的普通明文流量。这是集群开启网格、准备把存量明文服务迁往零信任时的默认过渡态。
- `STRICT`（严格加密模式）：服务端彻底关掉明文入口，只接受经过验证的合法 mTLS 连接，任何明文 TCP 请求到达后当场被重置拒绝。
- `DISABLE`（禁用模式）：服务端拒绝 mTLS 握手，只接收明文流量（常见于某些绝对不允许代理插手加密、或者对接老旧非网格系统的特殊豁免端口）。
- `UNSET`（未指定）：继承上一级作用域（例如命名空间级或全网格级）的策略；若全网格均未显式配置，Istio 控制面默认按 `PERMISSIVE` 处理。

在 `PeerAuthentication` 的作用域继承规则里，有一条铁律是「细粒度就近覆盖粗粒度」：如果全网格在 `istio-system` 根命名空间里挂了一条全局 `PERMISSIVE`，但你在 `prod` 命名空间里挂了一条 `STRICT`，同时又为 `prod` 命名空间里某个还挂着外部老旧监控探针的特定 Pod 的 `9090` 端口配了 `portLevelMtls` 设为 `DISABLE`，那么最终生效的优先级顺序严格是 **端口级 > 工作负载级（`selector`） > 命名空间级 > 网格全局级**。

读到这里，一个喜欢深挖底层机制的工程师一定会立刻追问：在 `PERMISSIVE` 双轨模式下，服务端 Envoy 的 `:15006` 入站端口明明只有一个监听端口，它到底是怎么做到「来的是 mTLS 密文我就先拆 TLS、来的是明文 HTTP 我也能直接收下转发」的呢？

答案就藏在我们在第 03 篇讲过的 Envoy `Listener` 与 `tls_inspector` 监听器过滤器身上。

我们可以用 `istioctl proxy-config listener` 命令查看一个处于 `PERMISSIVE` 模式的 Pod 入站监听器配置，你会亲眼看到 `istiod` 极其巧妙地在 `:15006` 的 `virtualInbound` 监听器下面并行塞进了两条截然不同的 `FilterChain` 分支：

```bash
$ istioctl proxy-config listener orders-v1-7c6f8b9d5-k4m2p -n prod --port 15006
ADDRESS PORT  MATCH                                                                                    DESTINATION
0.0.0.0 15006 Trans: tls; App: istio-http/1.0,istio-http/1.1,istio-h2; Addr: *:8080                    InboundPassthroughClusterIpv4
0.0.0.0 15006 Trans: raw_buffer; Addr: *:8080                                                          InboundPassthroughClusterIpv4
```

盯紧上面输出里那两行 `MATCH` 条件。当一个 TCP 连接的三次握手刚刚落到 `:15006` 端口时，挂在最前排的 `tls_inspector` 会悄悄窥探客户端发来的前几个字节。如果它嗅出对端发过来的是一个标准 TLS `ClientHello` 握手包并且 ALPN 里带着 `istio-h2` 或 `istio-http/1.1` 标记，连接就被精准导流进第一条带 SDS 证书校验的 mTLS `FilterChain`；而如果对端发过来的是明晃晃的 `GET /api/orders HTTP/1.1` 明文，连接就平滑落进第二条 `raw_buffer` 明文 `FilterChain` 照常放行。一旦你把 `PeerAuthentication` 切换成 `STRICT`，`istiod` 做的唯一编译动作就是把底下那条 `Trans: raw_buffer` 的明文处理链条从监听器里干脆地抽掉——从此任何明文连接一撞上来连个匹配的处理链都找不到，瞬间就会在传输层被拒绝断连。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    CLI["客户端连接抵达服务端<br/>Envoy :15006 入站监听器"] --> INSP["tls_inspector 监听器过滤器<br/>嗅探首包协议与 ALPN 标识"]
    INSP -->|"匹配 TLS + istio ALPN"| FC1["mTLS FilterChain<br/>校验客户端 SPIFFE 证书并解密"]
    INSP -->|"匹配 raw_buffer（纯明文）"| CHK{"PeerAuthentication<br/>当前工作模式"}
    CHK -->|"PERMISSIVE 双轨兼容"| FC2["明文 FilterChain<br/>保留通道直接向内转发"]
    CHK -->|"STRICT 严格模式"| DROP["无匹配 FilterChain<br/>当场断开 TCP 连接"]
    FC1 --> APP["Pod 本地回环交付业务容器"]
    FC2 --> APP

    classDef in fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef tls fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef plain fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef err fill:#44475a,stroke:#ff5555,color:#f8f8f2

    class CLI,INSP,CHK in
    class FC1,APP tls
    class FC2 plain
    class DROP err
```

图 2 Envoy 入站监听器基于 tls_inspector 实现 PERMISSIVE 双轨分流与 STRICT 断连阻断的底层分支结构

看清服务端这半边的分支之后，别忘了通信是双方的——客户端 Envoy 又是怎么决定自己发出去的流量到底该走 mTLS 还是发明文的呢？

在早期的 Istio 版本里，运维人员不仅要配服务端 `PeerAuthentication`，还必须为每个服务手动编写一份 `DestinationRule` 显式声明 `trafficPolicy.tls.mode: ISTIO_MUTUAL`，两边一旦有一侧漏配立刻全网断流。而在现代 Istio 版本中，控制面默认启用了 Auto mTLS（自动 mTLS 协商）能力：`istiod` 站在全局上帝视角，早就知道目标 Pod 有没有注入 Sidecar、目标服务有没有被显式配置禁用 mTLS；只要客户端没有用 `DestinationRule` 强行覆写 `tls.mode: DISABLE`，且控制面探测到目标服务端具备 Sidecar 代理，客户端 Envoy 就会自动在出向 `Cluster` 里带上 TLS 上下文优先发起 mTLS，否则自动退回明文直连。

正因为服务端握有强制裁决权、客户端又有 `Auto mTLS` 托底，我们在真实生产集群里把一个原本全明文通信的微服务系统无痛迁到全网格 `STRICT` mTLS，绝不能靠「深夜发条通告一把全切」赌运气，而必须严格按下面这四个可量化观测的阶段稳步推进：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    S1["阶段一：全网格 PERMISSIVE 观测<br/>暴露明文调用存量清单"] -->|"退出信号：明文来源全部可枚举"| S2["阶段二：存量纳管与显式豁免<br/>逐个注入 Sidecar 或配 VM WorkloadEntry"]
    S2 -->|"退出信号：connection_security_policy=none 归零"| S3["阶段三：按命名空间分域切 STRICT<br/>先非核心域再核心交易域"]
    S3 -->|"退出信号：各域连续稳定运行且无 503 UF"| S4["阶段四：网格全局 STRICT 收口<br/>仅保留极少数端口级豁免并定期审计"]

    classDef stage fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef gate fill:#44475a,stroke:#8be9fd,color:#f8f8f2

    class S1,S2,S3 stage
    class S4 gate
```

图 3 从 PERMISSIVE 双轨平滑迁移到全网格 STRICT mTLS 的四阶段演进路线与退出门禁

如上图所示，这四步迁移动作每一步都必须靠数据说话，而不是靠人工感觉「应该差不多了」：在阶段一全网格处于 `PERMISSIVE` 时，直接查询 Prometheus 里的标准网格指标 `istio_requests_total{connection_security_policy="none"}`，就能精准打印出究竟是哪个未注入边车的 CronJob、哪台遗留虚拟机、或者哪个第三方采集器还在发明文请求；在阶段二，要么给漏网的 Kubernetes 负载补上注入标签重建 Pod，要么通过 `WorkloadEntry` 和 `WorkloadGroup` 把不得不留在虚拟机里的遗留系统接进网格颁证体系（或者针对明确无法改造的老端口显式记录在豁免清单里）；等到明文连接占比彻底归零之后，在阶段三先拿测试命名空间和非核心业务命名空间试水 `STRICT`（控制单次失败爆炸半径），观察满一个业务周期确认没有冒出 `503 UF` 建连失败后，最后再在阶段四把 `istio-system` 下的网格全局默认策略一锤定音收口为 `STRICT`：

```yaml
apiVersion: security.istio.io/v1
kind: PeerAuthentication
metadata:
  name: default
  namespace: istio-system
spec:
  mtls:
    mode: STRICT
```

顺带交代一句协议性能账：现代 Istio 边车间默认启用 TLS 1.2/1.3 与 HTTP/2 长连接复用配合 TLS 会话票据（Session Ticket），首次握手带来的额外一次往返微秒级耗时很快就被长连接池彻底摊平；反而是真正吃掉大规模网关性能的加密场景，往往出现在短连接突发高并发或客户端强行禁用连接复用的老旧业务里。

## 身份、凭证与准入名单：PeerAuthentication、RequestAuthentication 与 AuthorizationPolicy 三层协作

把所有服务间链路都锁进 mTLS 加密隧道并验明了双方工作负载的身份之后，零信任的最后半场——「验证终端用户是谁」与「精细裁决这笔请求有没有资格调用这个接口」——才刚刚拉开帷幕。

为什么有了 mTLS 强身份还远远不够呢？你可以设想一个电商集群里的真实场景：`gateway` 服务当然持有一张合法的 `cluster.local/ns/prod/sa/gateway` 证书，有权访问后端的 `orders` 服务；可问题是，当一位名叫 Alice 的普通注册用户通过 `gateway` 发起了一笔 `DELETE /admin/orders/all` 删库请求时，在 mTLS 传输层看来，这依然是一条来自合法 `gateway` 的合法加密连接。光靠工作负载证书，根本分不清站在网关后面的终端用户到底是普通买家 Alice，还是持有管理员权限的运维人员 Bob。

为了同时解决「服务是谁」「用户是谁」和「到底放不放行」这三个不同平面的问题，Istio 在安全域里立起了三根彼此独立、自下而上递进过滤的支柱，我先把它们的核心分工收进下面这张表里：

| 安全策略对象 | 核心回答的问题 | Envoy 内部执行位置 | 验证失败时的协议表现 |
| :--- | :--- | :--- | :--- |
| `PeerAuthentication` | 对端工作负载进程是谁（机器对机器） | 四层传输层 TLS 握手阶段 | 直接 TCP 连接重置或 TLS 握手报警，无 HTTP 响应码 |
| `RequestAuthentication` | 请求携带的终端用户 JWT 凭证是否有效（人对服务） | 七层 HTTP Filter（`envoy.filters.http.jwt_authn`） | 返回 `401 Unauthorized`（`Jwt issuer/signature invalid`） |
| `AuthorizationPolicy` | 结合源身份、目标操作与上下文条件，到底准不准过 | 七层 HTTP Filter（`envoy.filters.http.rbac` / `ext_authz`） | 返回 `403 Forbidden`（`RBAC: access denied`） |

先来看中间这一层负责核验终端用户凭证的 `RequestAuthentication`。

当客户端或者浏览器带着一枚由身份认证中心（如 Keycloak、Auth0 或公司统一 OAuth2 网关）签发的 JWT（JSON Web Token）请求网格服务时，过去每个微服务都得在代码里自己配公钥、拆 Base64、校验签名和 `exp` 过期时间；而现在只需要写一份声明式的 `RequestAuthentication` 挂在入口网关或目标工作负载上，Envoy 内部的 `jwt_authn` HTTP 过滤器就会在请求到达业务容器之前把公钥拉回来把关验签：

```yaml
apiVersion: security.istio.io/v1
kind: RequestAuthentication
metadata:
  name: jwt-verify
  namespace: prod
spec:
  selector:
    matchLabels:
      app: orders
  jwtRules:
  - issuer: "https://auth.example.com"
    jwksUri: "https://auth.example.com/.well-known/jwks.json"
    audiences:
    - "orders-api"
    forwardOriginalToken: true
```

读懂这段 YAML 时，有一个反直觉的语义陷阱几乎让九成初学者初次上线时直接踩空：配置了 `RequestAuthentication` 之后，如果一个攻击者发来一个压根没有携带 `Authorization: Bearer ...` 头部的匿名请求，Envoy 会不会返回 `401` 把它拦住呢？答案是绝对不会，它会畅通无阻地直接收到 `200 OK`。

原因就在于 Istio 对「认证（Authentication）」和「授权（Authorization）」边界的极致洁癖：`RequestAuthentication` 只负责检查「如果你带了 JWT 令牌，那这枚令牌的签名、签发者、受众和有效期必须合法，否则踢回 `401`」；至于「没带令牌的匿名请求到底允不允许访问 `/public/health` 还是必须拒绝访问 `/api/orders`」，那属于授权策略的职责，必须搭配下面要讲的 `AuthorizationPolicy` 才会生效。

此外，在规划 `RequestAuthentication` 的部署位置时，通常存在「入口网关统一验一次」和「网格内每一跳各自再验一遍」两条路线：绝大多数架构都会选择在边缘 Istio Ingress Gateway 统一校验终端用户 JWT（把 JWKS 公钥端点的可用性依赖和外部请求头清洗收敛在入口一处，防止全网格几十个服务的 Envoy 同时依赖外部认证中心抖动而全站 `401`），网关验签通过后，利用 Envoy `outputClaimToHeaders` 把可信的用户 ID 注入内部定制请求头，同时务必显式清除外部恶意伪造携带的同名内部请求头，后端微服务之间再安心依靠 mTLS 工作负载身份加上白名单策略接力信任——两层配合时，也要顺便盯紧所有网关和认证节点的 NTP 时钟同步，防止因为几十秒时钟偏差导致刚签发的新 JWT 被无辜当成尚未生效而拒掉。

最后，站在这套安全流水线最顶端的裁决官，就是声明式授权主力对象 `AuthorizationPolicy`。

它的配置骨架非常工整，核心由选择器 `selector`、执行动作 `action` 以及一组规则 `rules` 构成，每条规则内部用 `from`（谁发起的）、`to`（要干什么操作）和 `when`（满足什么附加条件）三个维度精细刻画准入条件。比如下面这份同时卡死「必须经由网关工作负载转交」且「必须持有管理员用户 JWT」才放行管理接口的组合授权策略：

```yaml
apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata:
  name: orders-admin-allow
  namespace: prod
spec:
  selector:
    matchLabels:
      app: orders
  action: ALLOW
  rules:
  - from:
    - source:
        principals: ["cluster.local/ns/prod/sa/gateway"]
        requestPrincipals: ["https://auth.example.com/admin-user"]
    to:
    - operation:
        methods: ["GET", "POST"]
        paths: ["/admin/orders/*"]
    when:
    - key: request.auth.claims[role]
      values: ["platform-admin"]
```

要真正吃透 `AuthorizationPolicy` 且在线上绝不把自己的核心服务一刀锁死，你必须把下面这四条由 Envoy `rbac` 过滤器严格执行的硬核求值铁律刻进肌肉记忆里：

第一条铁律是动作（`action`）的严格评估先后顺序：**`CUSTOM` 最先执行，`DENY` 其次拥有一票否决权，`ALLOW` 最后做白名单核准**（另外还有一个与拦截无关的 `AUDIT` 动作会并发运行，专门用来在不拦截任何真实流量的前提下把命中请求打标写入审计日志）。

只要集群里挂着任何一条 `CUSTOM` 策略（即通过 Envoy `ext_authz` 过滤器异步外呼 OPA 或公司自研风控引擎），请求最先过这一关；如果外部授权器拒绝，请求当场被截断并返回它给出的状态码；如果外部授权器放行，请求并不会就此直接进入业务容器，而是继续向下穿过 `DENY` 黑名单与 `ALLOW` 白名单。一旦被任何一条 `DENY` 策略命中，请求同样立即返回 `403`，后面哪怕写了十条 `ALLOW` 也救不回来。

第二条铁律，也是生产事故最高发的一条语义：对于任何一个工作负载，在没有任何策略挂载时默认是全放行；可一旦有哪怕一条 `ALLOW` 策略匹配到了该工作负载，它就瞬间切入「默认拒绝一切」的白名单封闭模式。

试想一下：原本你的 `orders` 服务同时被网关 `gateway`、风控 `risk`、对账 `reconcile` 以及 Prometheus 监控拉取接口四个调用方访问；有一天你想着「安全加固第一步，先给 `gateway` 加上一条 `ALLOW` 策略吧」，结果 `kubectl apply` 敲下去不到两秒钟，风控、对账和监控采集器在同一瞬间全部变成 `403 RBAC: access denied`。这绝不是 Istio 的 Bug，而是白名单声明的本质语义——没有写进 `ALLOW` 清单里的任何人，都算非法入侵。

第三条铁律是 YAML 缩进里的 AND（与）和 OR（或）布尔逻辑边界：同一条 `rule` 下面并排写出来的 `from`、`to`、`when` 三大段之间是 AND 关系（上面示例里必须同时满足「来自 `gateway`」「带合法管理员 JWT」「路径是 `/admin/orders/*`」「JWT 里带有 `role: platform-admin`」四重条件才会放行）；而在 `from` 数组内部的多个 `- source:` 元素之间、同一字段数组（例如 `methods: ["GET", "POST"]`）内部元素之间、以及顶层 `rules:` 数组的多个 `-` 规则之间，全部是 OR 关系。

第四条铁律则是两个身份字段极容易写错的格式细节：`source.principals` 填的是由 mTLS 证书提取出来的工作负载身份，**在编写 `AuthorizationPolicy` 时必须刻意省去开头的 `spiffe://` 协议前缀**（必须写成 `"cluster.local/ns/prod/sa/gateway"`，一旦手顺写成了 `"spiffe://cluster.local/..."` 就会永远匹配失败）；而 `source.requestPrincipals` 填的是由 `RequestAuthentication` 验签 JWT 后组装出来的 `<issuer>/<subject>` 字符串，两者之间固定使用正斜杠 `/` 拼接（例如 `"https://auth.example.com/admin-user"`，如果写成冒号就会失配）。

顺带一提，很多工程师容易把 Kubernetes 原生的 RBAC 授权和 Istio 的 `AuthorizationPolicy` 搞混：其实两者站在完全不同的控制平面上——RBAC 站在 `kube-apiserver` 门口，管的是「某个运维工程师或控制器能不能 `create`/`delete` Deployment 对象」；而 `AuthorizationPolicy` 站在业务 Pod 旁边的 Envoy 数据面上，管的是「`frontend` 微服务能不能向 `orders` 微服务发起 `POST /api/pay` 请求」。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    REQ["外部或集群内部请求进入<br/>服务端 Envoy :15006"] --> L1{"第一层：PeerAuthentication<br/>mTLS 握手与 SPIFFE 验签"}
    L1 -->|"STRICT 下收到明文或证书无效"| E1["传输层直接 Reset / TLS 握手失败"]
    L1 -->|"校验通过（提取 source.principal）"| L2{"第二层：RequestAuthentication<br/>jwt_authn 校验终端用户 JWT"}
    L2 -->|"携带了无效或过期 JWT"| E2["返回 HTTP 401 Unauthorized"]
    L2 -->|"JWT 有效或未带 JWT"| L3{"第三层：AuthorizationPolicy<br/>1. CUSTOM -> 2. DENY -> 3. ALLOW"}
    L3 -->|"命中 DENY 或未命中已有 ALLOW"| E3["返回 HTTP 403 RBAC: access denied"]
    L3 -->|"无 ALLOW 策略或成功命中"| APP["放行进入上游业务容器"]

    classDef chk fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef err fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class REQ,L1,L2,L3 chk
    class E1,E2,E3 err
    class APP ok
```

图 4 Envoy 从传输层 PeerAuthentication 到七层 jwt_authn 与 rbac 三层协作递进拦截管线

从上图中不难看出，三层机制之所以各自拥有截然不同的失败错误码，正是为了在纵深防御的同时把排障定域做到一清二楚：连 TCP 握手都没过去直接连接重置，找第一层 `PeerAuthentication`；收到 `401` 带认证头，找第二层 `RequestAuthentication`；收到 `403` 带 `RBAC: access denied`，百分百直接锁定第三层 `AuthorizationPolicy`。

而对于最后那 20% 无法用静态声明表达的复杂动态授权需求（例如「根据实时风控积分或用户账户余额判断能否放行」），Istio 也通过 `action: CUSTOM` 留出了基于 Envoy `ext_authz` 过滤器的外挂扩展口。不过在真正把这些高级特性放进集群之前，还有两道深埋在 HTTP 过滤链内部的关键机制必须讲透：一道是防绕过的 URL 路径规范化，另一道则是外部授权器 `ext_authz` 的协议选型与超时故障取舍。

先看最容易被攻击者撕开口子的路径规范化（Path Normalization）问题。设想你在 `orders` 服务前配了一条看似固若金汤的 `DENY` 规则，禁止外部访问 `/admin/*` 管理端点；结果渗透测试人员轻轻改写了一下请求路径，发出了 `GET /public/../admin/users`、`GET //admin/users` 或者经过百分号编码的 `GET /admin/%2e%2e/admin/users` 与 `GET /%61dmin/users`。如果 Envoy 拿着客户端发来的原始字符串直接和 `DENY` 列表做前缀比对，它会天真地认为 `/public/../admin/users` 只是在访问 `/public/`，于是痛痛快快放行给后端业务容器；而后端 Spring MVC、Nginx 或 Go Router 在分发路由前会自动折叠 `..`、合并多余斜杠并解码 `%61`，最终把这笔恶意请求精准投递到了管理接口上。

为了堵死代理与后端之间对同一条 URL 的「理解偏差」，Envoy 在 `HttpConnectionManager` 里专门提供了一组路径规范化开关（`normalize_path`、`merge_slashes` 和 `path_with_escaped_slashes_action`），而 Istio 则把它们收口进了 `MeshConfig.pathNormalization` 字段，允许平台按安全等级统一声明：

```yaml
apiVersion: install.istio.io/v1alpha1
kind: IstioOperator
spec:
  meshConfig:
    pathNormalization: DECODE_AND_MERGE_SLASHES
```

如上配置里的 `pathNormalization` 一共提供四个可选档位：`NONE` 完全保留原始路径不做处理（安全风险最高）；`BASE`（默认值）执行 RFC 3986 标准规范化，解析并折叠 `.` 与 `..` 段及规范化大小写十六进制编码；`MERGE_SLASHES` 在 `BASE` 基础上把连续的 `//` 合并为单斜杠 `/`；`DECODE_AND_MERGE_SLASHES` 则进一步解码 `%2f`、`%5c` 等转义斜杠后合并。不过需要明确的是，安全加固同样伴随着兼容性边界：如果你的后端 REST API 故意把转义斜杠当成业务资源 ID（例如 `/objects/bucket%2Ffile.json`），贸然开启 `DECODE_AND_MERGE_SLASHES` 可能会破坏业务路由匹配。此时更稳妥的做法是配合 EnvoyFilter 调整 `path_with_escaped_slashes_action`（例如在测试期先评估 `KEEP_UNCHANGED` 或严格拦截期切换为 `REJECT_REQUEST` 直接拒收可疑的转义斜杠请求），从源头上消除「代理看见的和后端看见的不是同一个路径」的歧义。

再来看 `action: CUSTOM` 挂载外部授权器（`ext_authz`）时的完整检查链与故障策略。在 `MeshConfig.extensionProviders` 中，Istio 同时支持对接 gRPC 协议（`envoyExtAuthzGrpc`，常见于 OPA-Envoy 插件）和 HTTP 协议（`envoyExtAuthzHttp`，常见于 OIDC 认证代理或存量 IAM 网关）两类外部授权引擎：

```yaml
apiVersion: install.istio.io/v1alpha1
kind: IstioOperator
spec:
  meshConfig:
    extensionProviders:
    - name: opa-grpc-authz
      envoyExtAuthzGrpc:
        service: opa-ext-authz.authz.svc.cluster.local
        port: 9191
        timeout: 1s
        failOpen: false
        includeRequestBodyInCheck:
          maxRequestBytes: 8192
          allowPartialMessage: true
    - name: oidc-http-authz
      envoyExtAuthzHttp:
        service: oauth2-proxy.authz.svc.cluster.local
        port: 4180
        timeout: 2s
        failOpen: false
        includeRequestHeadersInCheck: ["authorization", "cookie"]
        headersToUpstreamOnAllow: ["x-auth-user", "x-auth-groups"]
        headersToDownstreamOnDeny: ["location", "set-cookie"]
```

在上面这份声明里，`envoyExtAuthzGrpc` 底层走 HTTP/2 多路复用和结构化 Protobuf `CheckRequest`，把源 SPIFFE 身份、HTTP 方法、规范化后的路径、请求头及有界请求体切片一次性打包发给 OPA 策略引擎，延迟低且适合复杂数据面策略判定；而 `envoyExtAuthzHttp` 则更贴合传统 Web 网关与 OIDC 鉴权链路，可以直接透传 `authorization` 或 `cookie` 请求头去换取用户登录态，放行时通过 `headersToUpstreamOnAllow` 将权威身份头注入上游，拒绝时借助 `headersToDownstreamOnDeny` 将 `302` 重定向登录页原样吐给浏览器。配置完 `extensionProviders` 后，只需再编写一条 `action: CUSTOM` 并指向 `provider.name: opa-grpc-authz` 的 `AuthorizationPolicy`，`istiod` 就会把 `envoy.filters.http.ext_authz` 插入 `rbac` 过滤器之前执行。

下面这张状态机流程图完整还原了一条请求进入 `AuthorizationPolicy` 三层过滤管线时，路径规范化、`CUSTOM` 外呼、`AUDIT` 影子审计、`DENY` 一票否决与 `ALLOW` 默认拒绝的精确跳转关系。

```mermaid
%%{init: {'theme': 'dracula'}}%%
stateDiagram-v2
    [*] --> Norm: "HttpConnectionManager 路径规范化<br/>(BASE / MERGE_SLASHES / DECODE)"
    Norm --> Audit: "并行评估 AUDIT 影子规则<br/>(仅记录审计标记，不阻断)"
    Norm --> CustomChk: "存在匹配的 CUSTOM 策略?"
    CustomChk --> ExtCall: "是：触发 ext_authz gRPC/HTTP Check"
    CustomChk --> DenyChk: "否"
    ExtCall --> DenyChk: "外部返回 OK / 200（可注入身份头）"
    ExtCall --> ExtFail: "超时或外部服务宕机"
    ExtFail --> DenyChk: "failOpen: true（故障开放）"
    ExtFail --> Rejected: "failOpen: false（默认故障关闭 403/503）"
    ExtCall --> Rejected: "外部显式拒绝（返回策略码）"
    DenyChk --> Rejected: "命中任意 DENY 规则（403）"
    DenyChk --> AllowExists: "未命中 DENY"
    AllowExists --> Passed: "该工作负载无任何 ALLOW 策略"
    AllowExists --> AllowChk: "存在至少一条 ALLOW 策略"
    AllowChk --> Passed: "命中任意 ALLOW 规则"
    AllowChk --> Rejected: "未命中任何 ALLOW（默认拒绝 403）"
    Passed --> [*]
    Rejected --> [*]
```

图 5 Envoy 路径规范化与 AuthorizationPolicy（CUSTOM、DENY、ALLOW、AUDIT）三层求值状态机

从上图中不难看出，外部授权器最棘手的架构权衡就压在 `ExtFail` 分支的 `failOpen` 开关上。**`ext_authz` 的 `failOpen` 参数本质上是在「业务可用性优先」与「零未授权放行优先」之间做显式站队。** Istio 默认将其设为 `false`（故障关闭），意味着只要外部 OPA 集群网络抖动或超过 `1s` 超时阈值，全网挂载了该策略的流量都会立刻失败返回 `403` 或 `503`——这虽然死守住了安全底线，却也把外部授权服务直接拉进了数据面热路径，变成与当年 `Mixer` 如出一辙的同步单点依赖。反过来，如果将其改为 `true`（故障开放），授权器宕机期间业务依然保持可用，但任何未授权请求都会长驱直入穿透到后端服务。在线上集群里，涉及资金、权限和 PII 数据的接口通常必须保持 `failOpen: false`，同时通过将 OPA 部署为同节点或同 Pod 的本地轻量 sidecar、开启有界请求体限制以及配好严谨的超时和熔断阈值来消除跨机房抖动；只有处于灰度影子测试阶段或非敏感软风控链路，才适合谨慎启用 `failOpen: true` 并对放行降级事件建立最高等级告警。

## 安全策略上线翻车实录：五个经典排障反例与定位命令

讲透了身份、传输加密和授权策略的所有机制，最后我想带你直接走进真实的生产值班现场。安全策略跟普通路由规则最大的不同在于「平时静默无声，一旦写错一个字母立刻全站报错阻断」，而且出错的往往不是语法报错，而是表面上完全合法、跑起来却南辕北辙的逻辑反例。下面这五个在各家一线大厂反复出现过的经典翻车现场，值得你在上线任何一条安全策略前先过一遍。

第一个经典反例，就是刚才提过的「首条 `ALLOW` 上线瞬间锁死全站监控与兄弟调用」。

假设一个团队刚给核心服务 `orders` 写了一套完美的白名单，只允许 `gateway` 调用。刚一提交，不仅业务对账任务大面积报错 `403`，连平台监控团队的 Prometheus 采集器也彻底抓不到 `orders` 容器里业务端口暴露出来的 `/metrics` 指标了（注意：`15090` 端口的 Envoy 自身统计指标走特殊处理，但业务容器自己监听的 `/metrics` 业务指标端点依然经过 `:15006` 入站过滤链）。

要彻底根绝这种误伤，最稳妥的生产上线纪律是采用「`AUDIT` 影子审计先行」两步走：上线任何一条 `ALLOW` 策略之前，先把同一个 `selector` 和 `rules` 下的 `action` 设为 `AUDIT` 下发运行几天：

```yaml
apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata:
  name: orders-audit-trial
  namespace: prod
spec:
  selector:
    matchLabels:
      app: orders
  action: AUDIT
  rules:
  - from:
    - source:
        principals: ["cluster.local/ns/prod/sa/gateway"]
```

挂上 `AUDIT` 策略后，Envoy 在转发流量时一笔都不会拦，却会在所有命中或触发审计条件的日志和追踪跨度里默默打上审计标记；运维只需要收集一两天的审计记录确认所有合法调用方全部覆盖完整、没有遗漏对账 Job 和 Prometheus 抓取来源，再放心地切为 `ALLOW` 正式收口拦截。

第二个经典反例，则是跨团队分别配置导致的两端 TLS 模式对撞：`PeerAuthentication` 开了 `STRICT`，可客户端命名空间不知谁写了一份 `DestinationRule` 把 `trafficPolicy.tls.mode` 设成了 `DISABLE`。

这时候两份 YAML 各自提交时都能轻松通过 API Server 准入校验，可一旦请求发出去，调用方 Envoy 拿着明文去撞接收方 Envoy 只收 mTLS 的 `:15006` 端口，当场触发 `503 UF`（或 `503 UC`）连接重置。排查这种跨对象撞车时，只需要分别在两端 Pod 上敲下两条诊断命令对照一下就水落石出：

```bash
# 1. 在客户端 Pod 查目标 Cluster 是否关闭了 TLS 上下文（关注 TLS CONTEXT 列）
$ istioctl proxy-config clusters gateway-6b7d8c-x9k2p -n prod --fqdn orders.prod.svc.cluster.local -o json | grep -A 5 "transportSocket"

# 2. 在服务端 Pod 查 :15006 入站监听器的 FilterChain 是否还保留着 raw_buffer 明文分支
$ istioctl proxy-config listener orders-v1-7c6f8b9d5-k4m2p -n prod --port 15006
```

在第一条命令里，如果客户端 `Cluster` 的 `transportSocket` 压根为空（说明 `DestinationRule` 显式关闭了 `Auto mTLS` 准备发明文），而在第二条命令里服务端 `:15006` 端口的 `MATCH` 列表里只剩下了 `Trans: tls` 却不见 `Trans: raw_buffer` 的踪影，案子立刻就破了。

第三个经典反例，是前面拆解过的「只配 `RequestAuthentication` 放任匿名访问」与「忘记在 `AuthorizationPolicy` 补上 `requestPrincipals: ["*"]`」。

很多开发同学从网上抄了一段 `RequestAuthentication` 配置上去，拿了一枚篡改签名的假 Token 去测试，看到 Envoy 干脆地返回了 `401`，于是心满意足地宣布接口鉴权上线成功。结果第二天安全渗透测试团队顺手把 `Authorization` 请求头整个删掉重新发了一遍请求，接口竟然欢快地吐出了 `200 OK` 和全量敏感数据。想要真正做到「必须携带任意合法 JWT 才能进门」，必须在同一工作负载上配对加上下面这段兜底授权规则：

```yaml
apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata:
  name: require-jwt
  namespace: prod
spec:
  selector:
    matchLabels:
      app: orders
  action: ALLOW
  rules:
  - from:
    - source:
        requestPrincipals: ["*"]
```

加上这条规则之后，没带 JWT 的匿名请求因为 `requestPrincipals` 为空匹配不到 `["*"]`，当场就会被 `AuthorizationPolicy` 用 `403` 拦在门外，从而与 `RequestAuthentication` 针对过期/伪造令牌返回的 `401` 严丝合缝地拼成完整防线。

第四个经典反例，是 `AuthorizationPolicy` 规则匹配静默失效的「隐形字符陷阱」：要么在 `principals` 里习惯性加上了 `spiffe://` 前缀（把 `cluster.local/ns/...` 写成了 `spiffe://cluster.local/ns/...`），要么在 `rules` 里把原本想要 `AND` 并列生效的两个条件多写了一个 `-` 短横线拆成了两条 `OR` 规则，又或者是开启 Envoy RBAC 调试日志时发现客户端压根走的是明文连接导致 `source.principal` 根本提取不出来。面对令人抓狂的「策略明明配了却莫名其妙 403」，最直接的定域利器就是打开 Envoy 本地 RBAC 组件的调试日志，让数据面亲口告诉你它在求值时拿到了什么身份、撞在了哪一条规则名字上：

```bash
$ istioctl proxy-config log orders-v1-7c6f8b9d5-k4m2p -n prod --level rbac:debug
$ kubectl logs orders-v1-7c6f8b9d5-k4m2p -n prod -c istio-proxy --tail=20 | grep "rbac"
```

输出日志里会一字不差地打印出 `enforced denied, matched policy none` 或是实际提取出来的 `principal` 字符串，比肉眼干瞪着 YAML 猜半天快上十倍。

第五个经典反例，则往往爆发在集群某一个业务命名空间刚刚切换成 `STRICT` mTLS 的那一刻：业务流量明明走得好好的，可 Pod 却在几十秒后因为 kubelet 的 Liveness/Readiness HTTP 健康检查探针连续超时而集体进入 `CrashLoopBackOff` 重启。

为什么会这样呢？想一想 kubelet 的运行位置你就明白了：kubelet 是直接跑在宿主机节点上的二进制进程，它并没有注入 Sidecar 代理，自然也就手里没有 SPIFFE 证书。当 kubelet 按照 Pod YAML 里的 `httpGet: path: /healthz, port: 8080` 直接向 Pod IP 发起明文探测请求时，如果该命名空间刚切到 `STRICT`，数据包照样被 `iptables` 劫持进 `:15006` 端口，然后被冷酷的 `STRICT` 规则一脚踢回。在现代 Istio 中，虽然控制面默认开启了健康检查探针重写（Webhook 注入时自动把 kubelet 的探测目标改写到 `:15020/app-health/...` 由 `istio-agent` 本地代理透传而不走外部 mTLS 校验），但如果你遇到的是老旧历史 Pod、显式关闭了探针重写开关、或者存在绕过注入重写的特殊端口探针，就必须在 `PeerAuthentication` 里用 `portLevelMtls` 单独为该探针端口放开 `PERMISSIVE` 或 `DISABLE` 豁免：

```yaml
apiVersion: security.istio.io/v1
kind: PeerAuthentication
metadata:
  name: orders-probe-exempt
  namespace: prod
spec:
  selector:
    matchLabels:
      app: orders
  mtls:
    mode: STRICT
  portLevelMtls:
    8081:
      mode: PERMISSIVE
```

如上所示，通过工作负载级 `STRICT` 守住核心 `8080` 业务端口，同时用 `portLevelMtls` 仅对 `8081` 探针或遗留指标端口保留局部 `PERMISSIVE` 豁免，既避免了为了迁就一个管理端口而让整个命名空间退回全明文风险，又保住了健康检查稳定性。

最后，我把这五个反例和日常安全排障时最高频的错误症状总结成下面这张速查表，方便你在应急值班时按响应码一键定域：

| 异常响应与现象 | 所属安全层 | 最可能根因 | 第一条验证命令与修复动作 |
| :--- | :--- | :--- | :--- |
| 连接被重置或 `503 UF` | 传输层 `PeerAuthentication` | 服务端 `STRICT` 遇到明文调用方（如未注入 Pod 或 `DR` 设了 `DISABLE`） | 查 `proxy-config clusters` TLS 上下文与 `:15006` 监听链；确认是否漏注入 |
| 全站突然大量报 `401` | 认证层 `RequestAuthentication` | IDP 的 `jwksUri` 不可达、配置错误或集群节点 NTP 时钟偏移超窗 | 核对 `istiod` 与 `istio-proxy` 日志中的 JWKS 拉取错误及集群时间 |
| 匿名未带 Token 却返回 `200` | 认证与授权配合缺失 | 只配了 `RequestAuthentication`，未配要求 `requestPrincipals: ["*"]` 的 `ALLOW` 策略 | 补充配对的 `AuthorizationPolicy` 强制要求携带有效 JWT |
| 刚加策略就全员 `403` | 授权层 `AuthorizationPolicy` | 首条 `ALLOW` 策略激活了默认拒绝；或 `principals` 误加了 `spiffe://` 前缀 | 开启 `rbac:debug` 核对 `principal` 字符串，改用 `AUDIT` 跑通白名单后再切 `ALLOW` |
| 切 `STRICT` 后 Pod 健康检查失败 | 节点 kubelet 探针兼容 | kubelet 节点侧发起明文探针，且探针重写未生效或走了自定义端口 | 检查 Pod 注入注解探针端口重写状态，或通过 `portLevelMtls` 做单端口豁免 |

## 总结

在今天这篇文章中，我为你详细讲解了 Istio 服务网格如何从零信任第一性原理出发，依托 SPIFFE 工作负载身份、mTLS 双向传输加密与声明式认证授权三层协作，建立起业务代码无感的服务间安全防线。

回顾整条推演主线，我们先剖析了容器 IP 漂移和东西向横向渗透如何击穿传统「城墙模型」，看清了 Kubernetes `NetworkPolicy` 只能做 L3/L4 网络分段却无法提供密码学身份与七层授权的本质边界；随后我们钻进 Pod 内部还原了 `spiffe://<trust-domain>/ns/<ns>/sa/<sa>` 身份标准，并用 `istioctl proxy-config secret` 实证了 `istio-agent` 如何利用 Projected Token 向 `istiod` CA 申请短寿命证书、做到私钥永不出容器并通过 SDS UDS 接口每 12 小时自动无感轮换；接着在传输层拆开了 Envoy `:15006` 入站监听器内部 `tls_inspector` 的双 `FilterChain` 分支，理顺了从 `PERMISSIVE` 双轨观测、清理明文存量到全网 `STRICT` 收口的四阶段平滑迁移法；最后把 `PeerAuthentication`、`RequestAuthentication` 与 `AuthorizationPolicy` 的错误码分层、`CUSTOM/DENY/ALLOW` 求值次序以及 `principals` 省去 `spiffe://` 前缀等生产铁律拧成了五条可直接对照排障的实战清单。

到这里为止，服务网格对流量的「行为控制」（第 04 篇）与「信任防护」（本篇）两大核心能力已经全部落地生根。不过，无论是步进金丝雀放量时盯住错误率曲线，还是 `PERMISSIVE` 迁移期间清点残留明文连接，乃至排查 `403 RBAC` 误杀，所有这些精准决策都离不开背后那双看得见一切的眼睛——在下一篇文章 [[云原生/服务网格/06 可观测性——分布式追踪、指标与访问日志|06 可观测性——分布式追踪、指标与访问日志]] 中，我们就一起揭开 Envoy 与 Istio 三大遥测支柱的内部真相。

## 参考资料

1. Istio Official Documentation, *Security Concepts (Authentication, Authorization & Identity)*: https://istio.io/latest/docs/concepts/security/
2. SPIFFE Official Specification, *The SPIFFE Identity and Verifiable Identity Document (SVID)*: https://spiffe.io/docs/latest/spiffe-about/overview/
3. Istio Official Tasks, *Mutual TLS Migration (PERMISSIVE to STRICT) & Authorization*: https://istio.io/latest/docs/tasks/security/
4. Istio Official Reference, *PeerAuthentication, RequestAuthentication & AuthorizationPolicy (security.istio.io/v1)*: https://istio.io/latest/docs/reference/config/security/
5. Envoy Official Documentation, *Secret Discovery Service (SDS), JWT Authentication & RBAC HTTP Filter*: https://www.envoyproxy.io/docs/envoy/latest/configuration/security/secret
6. Kubernetes Official Documentation, *ServiceAccount Token Volume Projection*: https://kubernetes.io/docs/tasks/configure-pod-container/configure-service-account/
7. Istio Source Code, `security/pkg/nodeagent/` & `pilot/pkg/security/authn/`: https://github.com/istio/istio
