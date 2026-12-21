---
title: "01 服务网格概述——从微服务治理痛点到Sidecar模式"
date: 2026-12-16
tags: [云原生, 服务网格, Istio, Kubernetes, 网络]
keywords: [ServiceMesh, Sidecar, Envoy, iptables, KEP-753, mTLS, 胖客户端SDK]
aliases: [服务网格概述, 从微服务治理痛点到Sidecar模式]
---

# 01 服务网格概述——从微服务治理痛点到Sidecar模式

**摘要：**

把单体应用拆成微服务之后，系统复杂度并没有消失，而是从进程内部的函数调用转移到了服务之间的网络通信上。服务发现、超时重试、熔断限流、身份认证与链路追踪在每一次跨机调用上反复出现，这就引出了云原生架构里最核心的一道放置题：治理逻辑究竟应该写在哪里。本文沿着「业务代码硬编码 → 胖客户端 SDK → 同 Pod Sidecar 代理」的三代演进脉络，讲透服务网格为什么必然诞生。我们先通过五层链路的重试风暴、CVE 升级螺旋与多语言木桶效应，看清 Spring Cloud 和 Dubbo 等进程内 SDK 在面对跨语言混部、线程隔离与策略漂移时的结构性天花板，并对比集中式 ESB 总线的失败教训；随后回到 Kubernetes Pod 共享 Network Namespace 的内核底座，用真实 `iptables` 规则、`conntrack` 状态记录、`SO_ORIGINAL_DST` 系统调用、`REDIRECT` 与 `TPROXY` 对比、探针端口重写和 DNS 拦截还原 Sidecar 如何以 `15006` 和 `15001` 端口透明接管全部东西向流量并绕过宿主机 `kube-proxy`；接着剖析 KEP-753 原生 Sidecar 如何靠 `restartPolicy: Always` 和逆向优雅停机彻底根治传统边车的启动竞态、Job 滞留与停机断网难题；最后给出 Sidecar 服务网格的四笔工程代价、南北向与东西向分工边界以及落地前的五项评估准则。

## 从函数调用到跨机快递：治理逻辑的三代迁移

今天我和你分享的主题是：服务网格到底解决什么问题，以及微服务治理逻辑是如何一步步演进到 Sidecar 模式的。

在学习容器与 Kubernetes 编排时，我们一直强调微服务架构能够让不同团队独立开发、独立扩缩容和独立发布。

不过，当业务团队真正把一个百万行级别的单体应用拆成几十个甚至上百个微服务之后，工程现场最先撞上的往往并不是开发效率的提升，而是一大堆以前从未见过的网络故障。

要理解为什么会这样，你只需要对照一下拆解前后「一次下单请求」在底层究竟发生了什么变化。

在单体时代，订单模块调用库存模块，本质上只是同一个操作系统进程内部的一次函数调用：参数压栈、跳转到目标地址执行、拿到返回值退栈，整个过程走的是内存总线，耗时在纳秒级别，既不会丢包，也不存在对端进程假冒身份的可能。

可一旦把它们拆成两个独立部署的容器服务，原先那次内存里的函数调用就变成了一次跨越宿主机网卡与交换机的网络通信。

这就好比把原本同一间办公室里递张纸条就能确认的工作，改成了隔着一座城市互寄快递：快递可能会晚点、可能会丢件、可能会被中间人冒领，甚至整片快递网点都有可能突然停运。

早在 1994 年，Sun 公司的工程师 Peter Deutsch 等人就总结过著名的「分布式计算八大谬论」，前四条直到今天依然每天都在机房里应验：网络并不可靠、延迟并不为零、带宽并非无限、网络也并不安全。

在单体进程里，这些分布式难题被操作系统的进程边界挡在了门外；而微服务拆分亲手拆掉了这道边界，把原本藏在少数架构师视野里的分布计算复杂度，铺到了每一条服务调用路径上。

把这几条失效的假设翻译成具体的工程需求，其实就对应着微服务通信每一跳都在索要的五类治理能力：服务发现与负载均衡、超时与重试、熔断与限流、身份认证与传输加密，以及指标、日志和追踪这样的可观测性数据。

而且你仔细算一下就会发现，这五类需求天然作用在「每一次调用跳」上，而不是作用在「每一个服务」上：集群里有 `N` 个微服务时，潜在的调用边数量会以 `N * (N - 1) / 2` 的规模膨胀。

如果我们在系统里完全不做这些治理，或者把策略控制权完全散放出去，会发生什么后果呢？不妨推演一个在生产事故复盘里反复出现过的经典反例：重试风暴（Retry Storm）。

假设你的系统有一条五层深的服务调用链，从入口网关依次经过订单服务、库存服务、优惠券服务，一直调到底层的账务服务，而且每一层都按「教科书」标准配了 `1 秒超时、失败重试 3 次`。

单看任何一层，这都是非常合理的健壮性保护；可一旦最底层的账务数据库出现持续两秒的慢查询抖动，第一层等待超时后重发 `3` 次，每次又触发第二层各自重发 `3` 次，五层逐级乘积叠加下来，最坏情况下一个原始请求会被放大成 `3` 的 `5` 次方，也就是 `243` 个下游请求。

更致命的是，每一层服务的线程池和连接池全都被这些重复挂起的请求占满，下游刚准备从慢查询里喘口气，就被上游逐层放大的重试洪水彻底打死，本来是为了抵抗偶发抖动的重试机制，反而成了亲手引爆全站雪崩的导火索。

再看安全与合规上的反事实推演。如果内网没有统一的加密与身份认证机制，所有微服务之间靠着明文 HTTP 或私有 RPC 协议直接通信，那么只要攻击者攻破了边缘层的一台容器，就能顺着集群扁平网络直接横向扫描并伪装成任意上游去调用核心支付接口，而且这种攻击在没有强身份凭据的情况下几乎无从拦截。

面对这些每一跳都绕不开的治理需求，软件工程界前后一共交出了三代截然不同的答案，而区分这三代方案的核心标尺只有一条：**治理逻辑究竟放在哪里执行，又由谁来统一控制。**

第一代做法最原始，就是把治理逻辑直接硬编码进业务代码里。

早期的服务在发起 HTTP 或 TCP 调用前，需要开发工程师自己在业务方法里写一个 `for` 循环做重试、写死几个后端 IP 做轮询、或者自己加载本地证书文件建 TLS 连接。

这种做法连一个稍微像样的系统都撑不住：重试退避策略和业务下单逻辑搅成一团，稍微想改一下超时时间就得翻遍所有调用点重新编译发版，更不用说在几百个服务里统一推行双向 TLS 安全加密了。

为了把开发工程师从重复写轮子里解放出来，工业界在 2011 年到 2015 年间迎来了第二代答案，也就是以 Netflix OSS（Eureka、Ribbon、Hystrix、Feign）、Spring Cloud、Twitter Finagle 以及阿里开源的 Dubbo 为代表的「胖客户端 SDK（Fat Client SDK）」时代。

在胖客户端 SDK 模式下，架构师把服务发现、负载均衡、熔断器和重试逻辑统一封装成了一套语言库，比如 Java 团队熟悉的 Spring Cloud 只需要在接口上加几个注解就能用起来：

```java
@FeignClient(name = "inventory-service", fallback = InventoryFallback.class)
public interface InventoryClient {

    @HystrixCommand(commandProperties = {
        @HystrixProperty(name = "execution.isolation.thread.timeoutInMilliseconds", value = "800"),
        @HystrixProperty(name = "circuitBreaker.requestVolumeThreshold", value = "20")
    })
    @PostMapping("/api/v1/deduct")
    DeductResult deductStock(@RequestBody DeductRequest req);
}
```

从上面这段 Java 接口声明可以看到，开发工程师确实不用再手写线程池隔离、滑动窗口统计和轮询算法了，只要引入 Maven 依赖并加上 `@FeignClient` 和 `@HystrixCommand`，一套开箱即用的客户端治理能力就直接寄生在了业务进程内部。

类似地，在以 Dubbo 为代表的 RPC 框架体系里，团队也是通过客户端 `Filter` 扩展点把注册发现、负载均衡与失败重试织进调用管道里，比如下面这段常见的 Dubbo 消费端配置：

```xml
<dubbo:reference id="inventoryService"
                 interface="com.example.inventory.InventoryApi"
                 loadbalance="leastactive"
                 retries="2"
                 timeout="800"
                 filter="tracing,circuitBreaker" />
```

在这条配置背后，Dubbo SDK 在业务 JVM 进程内拦截了每一次 `InventoryApi` 的动态代理调用，把活跃请求数最少的节点挑出来发包，同时记录熔断计数并沿调用链向上下游传递追踪上下文。而在 gRPC 生态里，语言级的 `ClientInterceptor` 也是完全相同的套路。

对于早期纯 Java 技术栈的团队而言，这套胖客户端 SDK 体系运转得相当顺畅，因为同一门语言内部不需要跨运行时共享代码，甚至 Hystrix 的线程池隔离还能直接复用 JVM 线程上下文。

不过，这种寄生在应用进程里的隔离模式本身也在消耗宿主机资源：每多对接一个下游服务，Hystrix 默认就要在业务进程内多划出一组独立线程池，线程栈内存占用和上下文切换成本都会直接压在业务 JVM 上，一旦容器内存限制收紧，业务线程和治理线程池就会互相挤占。

更早之前，业界在 2000 年代的 SOA（面向服务架构）浪潮里其实还尝试过另一条完全相反的集中式路线——企业服务总线（ESB，Enterprise Service Bus），试图把全部路由、协议转换和安全检查塞进集群中心的一套重量级总线上；结果就是所有服务流量都得先绕道中心总线再折返，中心总线不仅自己成了全集群的性能瓶颈和单点故障源，每次改一条路由规则还要排期协调总线团队，最终在组织协作和技术扩展性上双双崩溃。

而在胖客户端 SDK 这边，随着集群规模扩大以及团队技术栈走向多语言混合，这套「把治理库编译进业务进程」的架构也很快撞上了四堵怎么都绕不过去的硬墙：

第一堵墙是多语言重复建设与木桶效应。只要公司里同时存在 Java 核心业务、Go 边缘网关、Node.js 前端聚合层和 Python 算法推理服务，你就会痛苦地发现，Hystrix 或 Dubbo Filter 里那些精细的负载均衡和熔断状态机在 Go 和 Python 里根本没法直接复用。平台团队要么耗费成倍人力为每种语言重新造一遍轮子，要么接受新语言服务裸奔，结果往往是全公司整体治理水位被最弱的那门语言 SDK 拉平。

第二堵墙是 SDK 升级的死亡螺旋。治理框架本身也是软件，也会曝出严重 Bug、安全漏洞甚至停止维护——比如 2018 年底 Netflix 正式宣布 Hystrix 进入维护模式并建议迁移到 Resilience4j。由于治理代码以 JAR 包或 Go Module 形式死死焊在每个服务的构建产物里，一旦要修一个底层连接池缺陷或 TLS 漏洞，就意味着上百个业务仓库全部要改依赖版本、跑回归测试、排期重新发版，平台团队永远都在追赶上一轮还没有推完的升级队列。

第三堵墙是业务代码侵入与框架锁定。各种 `@HystrixCommand` 注解、Fallback 类、重试异常判定以及追踪上下文传递代码混在业务逻辑旁边，新同事入职得先啃厚重的框架文档；如果几年后公司想把一套老 RPC 框架替换掉，修改量往往不亚于重写一遍客户端调用层。

第四堵墙是策略漂移与不可审计。超时时间、重试次数散落在几百个独立仓库的配置文件里，有的服务配 `500 ms`、有的服务配 `30 秒`，想要回答「全集群里到底哪些服务开启了无限制重试」，或者把全公司默认超时统一从 `3 秒` 收紧到 `1.5 秒`，在 SDK 模式下只能逐个代码仓库翻配置，全局策略彻底沦为一纸空谈。

你可以把胖客户端 SDK 想象成每家住户自己打水井、自己买发电机并雇保安看门：小区只有十户人家时各家还能自给自足，可住进上千户之后，每家井水标准不一、发电机型号五花八门，物业根本不知道全小区的水电安全底线究竟在哪里。

**说到底，胖客户端 SDK 时代面临的困境，从来不是哪一家开源库写得不够好，而是「进程内函数库」这个交付形态本身走到了工程天花板。**

既然问题出在「治理逻辑跟着业务进程一起编译和发布」，那么破局的思路其实也就呼之欲出了：把治理逻辑从应用进程里彻底剥离出来，变成一个独立运行的旁路进程，守在每一个业务实例的旁边。

2016 年 4 月，由 Twitter Finagle 团队前核心成员创立的 Buoyant 公司发布了 Linkerd 1.0，第一次把原先跑在 JVM 进程内部的 Finagle 治理库拆成了一个独立的网络代理进程。

不过 Linkerd 1.0 当时依然运行在 JVM 之上，作为边车部署在每个业务实例旁边时，单代理进程动辄消耗三百 MiB 以上内存以及随之而来的 GC 停顿抖动，让大规模容器集群望而却步；直到同年 9 月，Lyft 公司开源了由 Matt Klein 主导、用 C++ 编写的高性能代理 Envoy，用极低的内存占用和动态 gRPC 下发 API 证明了旁路代理在生产规模下的可行性。

紧接着在 2017 年 4 月 25 日，Buoyant CEO William Morgan 发表了一篇在云原生历史上极具里程碑意义的博客，正式为这套架构命名为「服务网格（Service Mesh）」，并给出了那句经典定义：服务网格是一个专门用来处理服务间通信的基础设施层。

一个月之后的 2017 年 5 月，Google、IBM 与 Lyft 联合推出了 Istio 0.1，正式把「策略计算与配置下发」拆成控制面（Control Plane），把分布式的 Envoy 代理集群定型为数据面（Data Plane）；而在同一阶段，Buoyant 也推出了用 Rust 从零重写的极简数据面 Conduit 并在 2018 年 7 月合并成 Linkerd 2，HashiCorp 则在 2018 年 6 月推出主打虚拟机与容器混合接入的 Consul Connect，共同定型了现代服务网格的格局。

为了把这三代演进的工程取舍看得更清楚，我为你画了一张治理逻辑位置迁移的演进结构图，以及一张核心维度的横向对照表。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph G1["第一代：硬编码进业务"]
        B1["业务代码<br/>手写重试/轮询/TLS"] --> N1["直接走网络调用"]
    end

    subgraph G2["第二代：胖客户端 SDK"]
        B2["业务代码<br/>@FeignClient / Dubbo Filter"] --> SDK["进程内治理库<br/>Ribbon / Hystrix / gRPC Interceptor"]
        SDK --> REG["注册中心<br/>Eureka / ZooKeeper"]
    end

    subgraph G3["第三代：服务网格 Sidecar"]
        B3["纯净业务容器<br/>无治理依赖"] <-->|"localhost 透明劫持"| SC["同 Pod Sidecar<br/>Envoy 独立进程"]
        CP["控制面 istiod<br/>统一下发 xDS 与证书"] -.->|"gRPC 流式下发"| SC
    end

    G1 -->|"抽出公共库"| G2
    G2 -->|"跨进程解耦"| G3

    classDef app fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef lib fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef mesh fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef ctrl fill:#44475a,stroke:#ff79c6,color:#f8f8f2

    class B1,B2,B3 app
    class SDK,REG lib
    class SC mesh
    class CP ctrl
```

图 1 微服务治理逻辑从业务硬编码、胖客户端 SDK 到 Sidecar 服务网格的三代演进架构

从上图中不难看出，三代方案本质上是在不断把治理代码往业务代码的外层剥离：第一代把它揉在业务方法里，第二代把它抽到同进程的语言库里，第三代则直接借着操作系统的进程边界，把它挪到了业务进程之外的独立代理容器里。

| 对比维度 | 第一代：硬编码进业务代码 | 第二代：胖客户端 SDK | 第三代：服务网格 Sidecar |
| :--- | :--- | :--- | :--- |
| 治理逻辑载体 | 散落在业务方法内部 | 编译进应用进程的语言库 | 同 Pod 独立运行的代理进程 |
| 多语言支持度 | 零复用，每个服务各写一份 | 强绑定语言栈，跨语言极难统一 | 语言无关，C++ 或 Rust 代理通吃所有语言 |
| 治理能力升级方式 | 修改业务代码并逐个重发 | 升级构建依赖并全量重编译发版 | 业务代码零改动，独立升级控制面或代理镜像 |
| 策略一致性与审计 | 几乎无法统一和审计 | 配置散落在各服务仓库，易发生漂移 | 控制面集中声明 CRD 并全网格统一下发 |
| 额外运行期代价 | 无额外进程税，但维护成本极高 | 占用业务进程内存与线程池 | 每跳增加两次本地回环与用户态代理转发开销 |

当然，把治理逻辑挪到一个独立进程之后，一个最尖锐的工程问题立刻就摆在了面前：在传统的虚拟机或者单容器世界里，应用进程发出去的网络请求凭什么不改一行代码，就乖乖拐进这个旁路代理进程呢？

## 同舱而居的秘密：Pod 共享网络栈与 iptables 透明流量劫持

要回答「流量为什么会自动经过 Sidecar 代理」，我们必须把视角从高层的服务治理拉回到最底层的 Linux 内核与 Kubernetes Pod 机制上。

**其实，服务网格之所以直到 Kubernetes 普及之后才真正爆发，核心土壤正是 Pod 原生提供的「同舱共享网络栈」抽象。**

我在 [[云原生/Kubernetes核心原理与架构/03 为什么我们需要 Pod——从进程组、Infra 容器到原生 Sidecar 设计模式|03 为什么我们需要 Pod]] 中为你详细拆解过，Kubernetes 调度到宿主机上的每一个 Pod，在启动业务容器之前都会先拉起一个极简的 Infra 容器（也就是 `pause` 容器）作为 `PodSandbox`。

随后，Pod 里面的业务主容器和 `istio-proxy` Sidecar 容器都会通过 `setns()` 系统调用，加入到 `pause` 容器所持有的同一个 Network Namespace 当中。

而在 [[云原生/容器运行时与镜像原理/05 单机容器网络——Network Namespace、veth pair 与 Linux 网桥数据面|05 单机容器网络]] 中我们也验证过，共享同一个 Network Namespace 就意味着它们在内核协议栈眼里看到的是完全相同的虚拟网卡 `eth0`、本地回环设备 `lo`、路由表以及 `netfilter` 防火墙规则。

我们可以直接在运行着 Istio Sidecar 的宿主机节点上，用 `crictl` 查出同一个 Pod 里业务容器与 `istio-proxy` 容器的进程号，亲眼比对一下 `/proc/<pid>/ns` 目录下的命名空间链接：

```bash
$ crictl pods --name productpage-v1
POD ID              CREATED             STATE               NAME                              NAMESPACE
a3e91c4f02b11       12 minutes ago      Ready               productpage-v1-6c8f7d9b4c-x7k2p   default

$ crictl ps --pod a3e91c4f02b11
CONTAINER           IMAGE                       STATE               NAME
2f81b0d9a1c30       istio/examples-productpage  Running             productpage
9c44e7a2b5d12       istio/proxyv2:1.24.1        Running             istio-proxy

$ ls -l /proc/24108/ns /proc/24255/ns
/proc/24108/ns:
lrwxrwxrwx 1 root root 0 Dec 16 09:15 ipc -> 'ipc:[4026533102]'
lrwxrwxrwx 1 root root 0 Dec 16 09:15 mnt -> 'mnt:[4026533188]'
lrwxrwxrwx 1 root root 0 Dec 16 09:15 net -> 'net:[4026533105]'
lrwxrwxrwx 1 root root 0 Dec 16 09:15 pid -> 'pid:[4026533190]'

/proc/24255/ns:
lrwxrwxrwx 1 root root 0 Dec 16 09:15 ipc -> 'ipc:[4026533102]'
lrwxrwxrwx 1 root root 0 Dec 16 09:15 mnt -> 'mnt:[4026533241]'
lrwxrwxrwx 1 root root 0 Dec 16 09:15 net -> 'net:[4026533105]'
lrwxrwxrwx 1 root root 0 Dec 16 09:15 pid -> 'pid:[4026533244]'
```

对照上下两组输出里的 inode 编号，你可以立刻抓住两个极其关键的底层事实。

首先，业务进程 `24108` 与代理进程 `24255` 的 `mnt`（挂载视图）和 `pid`（进程号视图）编号各不相同，说明它们各自跑在彼此独立的镜像根目录与进程空间里，业务镜像完全不需要塞进任何 Envoy 二进制文件。

其次，它们的 `net` 命名空间同为 `net:[4026533105]`，说明业务容器与 Envoy 进程其实就共享同一张 `127.0.0.1` 回环接口和同一套 `iptables` 规则表，也正是基于这层网络共享，两者之间才能实现零跨机开销的本地协作。

接下来，真正的核心问题来了：最朴素的代理接入方式是让应用显式配置 `HTTP_PROXY=127.0.0.1:15001`，或者在业务代码里把目标地址硬改成代理端口，可那样做又回到了侵入式改造的老路。既然两个进程共享同一套内核网络栈，**Istio 怎么做到让应用容器不改一行代码、不加一个环境变量，就把所有进出流量悄无声息地送进 Envoy 呢？**

这里你可以把 Pod 的 Network Namespace 想象成小区门口的一座快递驿站：住户（业务容器）寄快递时只需要在包裹上写好收件人地址把件扔出家门，小区门卫（`iptables` 规则）在门口直接把所有向外寄出的包裹统一截进驿站；驿站在登记簿（内核 `conntrack` 表）里记下包裹原本的真实收件人，完成打包安检和加密后再贴上驿站自己的专属工牌（UID `1337`）寄出小区——因为带有驿站工牌，门卫一看就知道这是已经安检过的包裹，直接放行，绝对不会再把它塞回驿站里死循环。

回到真实的 Linux 内核网络栈，这个「小区门口拦包裹」的动作，就是靠 Pod Network Namespace 里的 `iptables` `nat` 表规则完成的。我们可以用 `nsenter` 切进上面那个 `productpage` Pod 的网络命名空间，把真实生效的 `nat` 表规则拉出来看一眼：

```bash
$ nsenter -t 24255 -n iptables -t nat -S
-P PREROUTING ACCEPT
-P INPUT ACCEPT
-P OUTPUT ACCEPT
-P POSTROUTING ACCEPT
-N ISTIO_INBOUND
-N ISTIO_IN_REDIRECT
-N ISTIO_OUTPUT
-N ISTIO_REDIRECT
-A PREROUTING -p tcp -j ISTIO_INBOUND
-A OUTPUT -p tcp -j ISTIO_OUTPUT
-A ISTIO_INBOUND -p tcp -m tcp --dport 15008 -j RETURN
-A ISTIO_INBOUND -p tcp -m tcp --dport 15020 -j RETURN
-A ISTIO_INBOUND -p tcp -m tcp --dport 15021 -j RETURN
-A ISTIO_INBOUND -p tcp -m tcp --dport 15090 -j RETURN
-A ISTIO_INBOUND -p tcp -j ISTIO_IN_REDIRECT
-A ISTIO_IN_REDIRECT -p tcp -j REDIRECT --to-ports 15006
-A ISTIO_OUTPUT -s 127.0.0.6/32 -o lo -j RETURN
-A ISTIO_OUTPUT ! -d 127.0.0.1/32 -o lo -m owner --uid-owner 1337 -j ISTIO_IN_REDIRECT
-A ISTIO_OUTPUT -o lo -m owner ! --uid-owner 1337 -j RETURN
-A ISTIO_OUTPUT -m owner --uid-owner 1337 -j RETURN
-A ISTIO_OUTPUT -o lo -j RETURN
-A ISTIO_OUTPUT -d 127.0.0.1/32 -j RETURN
-A ISTIO_OUTPUT -j ISTIO_REDIRECT
-A ISTIO_REDIRECT -p tcp -j REDIRECT --to-ports 15001
```

上面这段输出虽然有二十几行，但你只需要盯住「入站劫持」「出站劫持」和「防回环身份识别」这三条主线，就能把整个透明拦截逻辑吃透。

第一条是入站路径（`PREROUTING` → `ISTIO_INBOUND` → `ISTIO_IN_REDIRECT`）：当集群里其他 Pod 向当前 Pod 发起 TCP 连接时，数据包刚穿过虚拟网卡 `eth0` 进入 Pod 的网络命名空间，就会在内核 `PREROUTING` 钩子处被直接送进 `ISTIO_INBOUND` 链。

在放行掉 `15008`（HBONE 隧道保留端口）、`15020`（`istio-agent` 调试与指标融合端口）、`15021`（健康探针端口）以及 `15090`（Envoy Prometheus 指标端口）这四个基础设施保留端口之后，其余所有发往业务监听端口（比如 `:8080` 或 `:9080`）的 TCP 请求，全都会被 `-j REDIRECT --to-ports 15006` 改写目的端口，统一拐进 Envoy 监听的 `15006` 入站端口。

第二条是出站路径（`OUTPUT` → `ISTIO_OUTPUT` → `ISTIO_REDIRECT`）：当业务容器自己作为客户端向外发起 TCP 连接（例如请求下游 `reviews:9080`）时，内核协议栈在本地报文发送的 `OUTPUT` 钩子处捕获这个包并送进 `ISTIO_OUTPUT` 链。

由于普通业务容器并不是以 UID `1337` 运行的，如果目标不是本机回环 `127.0.0.1`，这个出站连接就会一路穿透到倒数第二条规则 `-A ISTIO_OUTPUT -j ISTIO_REDIRECT`，被改写成发往本机 `15001` 端口，正好撞进 Envoy 守候的出站监听端口里。

第三条则是至关重要、少一条就会立刻引爆死循环的「身份防回环规则」：`-A ISTIO_OUTPUT -m owner --uid-owner 1337 -j RETURN`。

因为在 `istio-proxy` 容器内部，Envoy 进程固定以系统用户 UID `1337`（即 `istio-proxy` 用户）的身份启动；当 Envoy 在 `15001` 端口收到业务请求并做完路由决策、准备向真正下游建连并发出新的出站包时，内核 `netfilter` 的 `xt_owner` 模块检查到发包套接字的宿主 UID 正好等于 `1337`，立刻执行 `RETURN` 跳出 `ISTIO_OUTPUT` 链直接放行，绝不会再把它转回 `15001`。

至于你看到前面几行针对 `-o lo` 与 `127.0.0.6` 的精细规则，它们其实是为了处理两个容易在边界踩坑的本地回环场景：第一，同 Pod 内业务进程自己访问 `127.0.0.1` 的另一个容器时命中 `-o lo -m owner ! --uid-owner 1337 -j RETURN` 直接放行，不让本舱内部调用无谓绕道代理；第二，当入站代理 `15006` 把流量从本机转发给业务端口时，Envoy 专门绑定 `127.0.0.6` 作为源地址，从而匹配首条 `-s 127.0.0.6/32 -o lo -j RETURN` 规则顺利送达业务进程，避免被再次错判为普通出站连接。

听到这里，敏锐的你一定会立刻追问一个极为关键的内核细节：`REDIRECT` 规则已经把数据包的目的 IP 和目的端口硬生生改写成了本机 `127.0.0.1:15001`，那 Envoy 从 `15001` 端口 `accept()` 拿到这条 TCP 连接之后，**Envoy 自己看到的对端目标地址已经成了 `127.0.0.1:15001`，它怎么知道业务容器一开始到底想连哪个上游服务呢？**

这个秘密，就藏在 Linux 内核的 `conntrack`（Connection Tracking，连接跟踪）模块以及一个名叫 `SO_ORIGINAL_DST` 的套接字选项里。

每当 `netfilter` 的 `nat` 表对一条新建连接的第一个 `SYN` 包执行 `REDIRECT`（本质上是一种特殊的本地 `DNAT`）时，内核都会把这条连接改写前的原始五元组稳稳记在 `conntrack` 状态表里；随后当 Envoy 接受这条连接时，挂载在 `15001` 监听器上的 `original_dst` 过滤器会立刻对着新建立的连接描述符执行一次 `getsockopt()` 系统调用，取回被改写前的真实目标：

```c
struct sockaddr_in orig_dst;
socklen_t len = sizeof(orig_dst);
if (getsockopt(conn_fd, SOL_IP, SO_ORIGINAL_DST, &orig_dst, &len) == 0) {
    /* orig_dst.sin_addr == 10.96.12.88, orig_dst.sin_port == htons(9080) */
}
```

正是通过这段极其轻量级的系统调用查询，Envoy 才得以从 `conntrack` 表里把改写之前真正的目标地址和端口（例如 Kubernetes Service VIP `10.96.12.88:9080`）原封不动地取回来。如果业务容器并发创建大量短连接而导致宿主机内核 `nf_conntrack_max` 表满并开始丢包，不仅普通连接会建连超时，透明代理也会连带丢失原始目的地址映射。

同样是修改网络包的目的地址，这里非常值得把服务网格的 `iptables` 劫持和我们在 [[云原生/Kubernetes核心原理与架构/16 Service、EndpointSlice 与 kube-proxy——从 iptables、IPVS 到 nftables 与 eBPF LB|16 Service、EndpointSlice 与 kube-proxy]] 中学过的 `kube-proxy` 做一次底层对照。

**你会发现一个经常被忽略的事实：在启用了 Sidecar 的网格里，东西向流量其实在 Pod 内部就彻底绕过了宿主机上的 `kube-proxy`。**

原因非常简单：`kube-proxy` 在宿主机 Network Namespace 的 `PREROUTING` 和 `OUTPUT` 链里写下 `KUBE-SERVICES` 规则，等着把发往 Service VIP `10.96.12.88:9080` 的连接做一次纯内核态的 `DNAT` 负载均衡；而 Sidecar Pod 内部的 `iptables` 早在报文离开 Pod 的 Network Namespace 之前，就已经用 `REDIRECT` 把连接截进了用户态的 Envoy。

Envoy 借助 `SO_ORIGINAL_DST` 取回 `10.96.12.88:9080` 后，直接在内部查阅由控制面下发的 `EDS` 端点列表，选出一个具体下游 Pod 的真实 IP（比如 `10.244.2.11:9080`），然后以 UID `1337` 发起一条直接连向 `10.244.2.11:9080` 的新 TCP 连接——因为这条新连接的目的 IP 已经是具体 Pod IP 而不是 Service VIP，所以报文走出 Pod 进入宿主机后，根本不会再命中 `kube-proxy` 的 `KUBE-SERVICES` 转发链。

为了让你把两端的完整接力一眼看穿，我把一个跨 Pod 请求从发出到送达的全程画进了下面这张数据包流转图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph PodA["发送端 Pod A（共享 Net NS）"]
        APP_A["业务容器 A<br/>connect(10.96.12.88:9080)"] -->|"1. OUTPUT 链命中"| IPT_A["iptables ISTIO_OUTPUT<br/>UID != 1337 重定向至 15001"]
        IPT_A -->|"2. REDIRECT 15001"| ENV_A["Envoy A 出站监听 :15001<br/>SO_ORIGINAL_DST 取回真实目标"]
        ENV_A -->|"3. UID 1337 放行<br/>直连目标 Pod IP"| ETH_A["Pod eth0 网卡"]
    end

    ETH_A -->|"4. Pod 网络传输（mTLS 加密流）"| ETH_B

    subgraph PodB["接收端 Pod B（共享 Net NS）"]
        ETH_B["Pod eth0 网卡"] -->|"5. PREROUTING 链命中"| IPT_B["iptables ISTIO_INBOUND<br/>REDIRECT 至 15006"]
        IPT_B -->|"6. 进入入站监听"| ENV_B["Envoy B 入站监听 :15006<br/>校验 SPIFFE 身份与 RBAC"]
        ENV_B -->|"7. 127.0.0.6 本地转发"| APP_B["业务容器 B :9080"]
    end

    classDef app fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef ipt fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef envoy fill:#44475a,stroke:#bd93f9,color:#f8f8f2

    class APP_A,APP_B app
    class IPT_A,IPT_B ipt
    class ENV_A,ENV_B envoy
```

图 2 跨 Pod 东西向流量经由 iptables REDIRECT 15001/15006 与 Envoy 双端代理的完整路径

如上图所示，整个跨服务调用过程里，发送端业务容器 A 以为自己在直接跟目标 Service VIP 说话，接收端业务容器 B 以为请求直接来自对端客户端，而中间的两次 `iptables` 重定向、两次回环接口转发以及两次 Envoy 用户态治理处理，全都隐形地发生在内核与边车之间。

除此之外，在真实生产环境里还有两项同样依赖劫持规则的隐蔽细节，一旦没搞明白就很容易在线上排查时陷入盲区。

第一项细节是集群开启智能 DNS 代理（`ISTIO_META_DNS_CAPTURE=true`）时的 UDP 拦截。由于前面看到的 `REDIRECT` 默认只捕获 TCP 流量，如果我们定义了一个指向外部域名的 `ServiceEntry` 或是跨集群 `.global` 服务名，集群内 CoreDNS 根本不认识它们；开启 DNS 捕获后，`istio-iptables` 会在 `ISTIO_OUTPUT` 链里额外把业务容器发往 UDP `53` 端口的查询包重定向到本机 `15053` 端口，交给 `istio-proxy` 里的 `istio-agent` 本地直接应答。

第二项细节则是健康探针（`readinessProbe` / `livenessProbe`）在全网格启用 `STRICT` mTLS 时的自动重写。宿主机上的 kubelet 并不携带 Istio 工作负载证书，如果 kubelet 直接向业务 Pod 的 `:8080/healthz` 发 HTTP 探针，进站时就会被 `ISTIO_INBOUND` 转给 `15006` 端口并因缺少 mTLS 证书被 Envoy 当场拒绝。

因此 Istio 的注入器在生成 Pod 模板时，会自动把业务容器原本的 HTTP 探针路径改写到 `15020` 端口上，同时把原始探测目标写进代理环境变量里供 `istio-agent` 消费，我们在注入后的 Pod YAML 里就能直接看到这种变化：

```bash
$ kubectl get pod productpage-v1-6c8f7d9b4c-x7k2p -o jsonpath='{.spec.containers[0].readinessProbe}'
{"httpGet":{"path":"/app-health/productpage/readyz","port":15020,"scheme":"HTTP"},"periodSeconds":10}
```

结合前面 `ISTIO_INBOUND` 对 `15020` 端口的 `RETURN` 放行规则，整个探测链条立刻就串起来了：kubelet 的探针绕过 `15006` 端口上的 mTLS 检查直达 `15020` 上的 `istio-agent`，再由 `istio-agent` 通过同 Pod 内部回环 `127.0.0.1:9080` 代为探测业务容器的真实健康路径，既不牺牲网格零信任安全，也不耽误 kubelet 摘除异常实例。

明白了规则本身，接下来还有两个紧密相连的工程落点需要交代清楚：第一，这些 `iptables` 规则是谁写进 Pod 里的；第二，Envoy 容器本身又是怎么无需修改业务 YAML 就自动塞进每个 Pod 里的。

对于第一个问题，写 `iptables` 规则必须拥有内核网络管理权限（即 `CAP_NET_ADMIN` 能力），而且必须在业务容器启动之前就写好。

在 Istio 的经典默认模式里，注入器会给 Pod 塞进一个名为 `istio-init` 的普通 Init 容器，这个容器启动后执行 `istio-iptables` 命令把规则写完就立刻退出，命令参数大致如下：

```bash
istio-iptables \
  -p 15001 \
  -z 15006 \
  -u 1337 \
  -m REDIRECT \
  -i "*" \
  -x "" \
  -b "*" \
  -d "15090,15021,15020"
```

你可以对照命令参数快速核对前面看到的 `nat` 表规则：`-p` 和 `-z` 分别指定出站与入站接管端口 `15001` 和 `15006`；`-u 1337` 指定免于出站重定向的代理 UID；`-m REDIRECT` 声明拦截模式；`-i "*"` 与 `-b "*"` 表示默认接管全部出站网段与入站端口；而 `-d` 则把 `15090`、`15021` 和 `15020` 这几个控制与探针端口排除在入站劫持之外。

不过在很多对安全基线极度严格的金融或政企集群里，哪怕是「只活一秒钟」的 `NET_ADMIN` Init 容器也会被安全准入策略直接拦截，这时就可以启用 `istio-cni` 组件：由跑在宿主机节点上的 CNI 插件链（串联在 `/etc/cni/net.d/` 主网络插件之后）在创建沙箱网络阶段直接切入 Pod 的 Network Namespace 写入 `iptables` 规则，从而让业务 Pod 彻底甩掉任何特权容器和 `NET_ADMIN` 权限，安全模型更加收敛。

而对于第二个问题——如何让全集群上千个 Pod 自动带上 Envoy 边车，我们在 [[云原生/Kubernetes核心原理与架构/06 API Server 安全与准入防线——认证、RBAC 授权、Webhook 与 CEL 策略|06 API Server 安全与准入防线]] 中学过的 `MutatingAdmissionWebhook`（变更准入 Webhook）就派上了用场。

当我们在命令行给命名空间打上一个标签并提交应用时，自动化注入链条就已经开始工作了：

```bash
$ kubectl label namespace default istio-injection=enabled
namespace/default labeled

$ kubectl apply -f productpage.yaml
deployment.apps/productpage-v1 created

$ kubectl get pods -n default
NAME                              READY   STATUS    RESTARTS   AGE
productpage-v1-6c8f7d9b4c-x7k2p   2/2     Running   0          28s
```

当 `productpage.yaml` 提交给 API Server 时，请求在持久化写入 etcd 之前会被准入链拦截并转发给 `istiod` 注册的 `sidecar-injector` Webhook；`istiod` 检查到命名空间带有 `istio-injection=enabled` 标签后，按平台统一的注入模板把 `istio-proxy` 容器定义、用于向 CA 申请证书的 ServiceAccount Token 挂载卷、以及前面提到的探针重写逻辑直接合入 Pod Spec 里。这就是为什么你原本只声明了一个业务容器，执行 `kubectl get pods` 时 `READY` 列却变成了 `2/2`。

需要补充一点技术选型的细节：Istio 默认采用 `REDIRECT` 模式劫持 TCP 流量，因为它实现简单且兼容性最好；但因为依赖 `conntrack` 改写地址，它原生不能直接接管普通 UDP 业务流量。

如果你确有接管普通 UDP 或需要让后端应用直接取回真实客户端源 IP 的特殊需求，Istio 也提供了基于 `TPROXY` 的拦截模式作为备选：它不再修改数据包里的目的地址，而是靠策略路由表配合套接字上的 `IP_TRANSPARENT` 选项，让内核把目的 IP 并非本机的流量直接「透明交付」给监听端口的代理进程，从而在内核层面原封不动地保留了源地址与原始目的地址，不过前提是宿主机内核开启了 `xt_TPROXY` 模块并且需要额外维护复杂的策略路由规则。

## 告别启动竞态与停机断网：从传统 Sidecar 到原生 Sidecar（KEP-753）

虽然透明劫持和自动注入把 Sidecar 模式的大门彻底推开了，但如果你在 Kubernetes v1.28 之前的生产集群里大规模运营过 Istio，几乎一定被传统 Sidecar 架构的生命周期折磨得焦头烂额。

**这个持续了将近十年的结构性顽疾，根源在于早期 Kubernetes 的 Pod 模型里压根没有「常驻辅助容器」这个概念。**

在 Kubernetes v1.28 引入原生 Sidecar 之前，一个 Pod YAML 里只有两个地方能放容器：一个是跑完必须 `exit 0` 退出才会放行后续流程的 `spec.initContainers`，另一个是所有成员一起并行拉起、长期常驻的 `spec.containers`。

由于 Envoy 代理必须跟业务应用同生共死，Istio 别无选择，只能把 `istio-proxy` 硬塞进 `spec.containers` 数组里，和业务容器平起平坐。

这一妥协在真实生产环境里直接引爆了三大结构性故障，每一种都曾让无数 SRE 工程师在半夜爬起来救火：

第一大故障是冷启动阶段的「启动竞态报错」。

试想一下，`istio-init` 在业务容器启动前已经把 `iptables` 劫持规则写进了内核，此时 `15001` 端口的重定向已经生效；随后 kubelet 并行拉起业务容器和 `istio-proxy`。

一个静态编译的 Go 或 Rust 微服务往往 `50 毫秒` 就启动完毕，立刻向外部数据库或配置中心发起建连请求，请求被 `iptables` 一脚踢进 `127.0.0.1:15001`；可此时的 `istio-proxy` 才刚刚加载完二进制、还在慢慢向 `istiod` 建连拉取 xDS 路由表，本地 `15001` 端口甚至还没开始 `listen()`。

结果就是业务容器第一批请求直接撞上 `Connection refused`，如果服务在启动阶段强依赖初始化拉取配置而失败退出，整个 Pod 就会直接跌入 `CrashLoopBackOff`。

第二大故障是离线 `Job` 和 `CronJob` 永远无法收敛退出。

很多团队在集群里跑大模型离线预处理或者定时数据清洗任务时，一旦所在的命名空间开启了网格注入，主计算容器兢兢业业跑完一小时并 `exit 0` 退出之后，你用 `kubectl get pods` 看到的却是这样一番僵持景象：

```bash
$ kubectl get pods -l job-name=daily-etl-job
NAME                    READY   STATUS    RESTARTS   AGE
daily-etl-job-9k4m2     1/2     Running   0          64m
```

原因在于 `Job` 控制器的判定标准极其死板：只要 `spec.containers` 里还有任何容器活着，Pod 就不算运行结束——`istio-proxy` 作为常驻代理进程依然健康地待在那里，既不退出也不释放节点上的 CPU 与 GPU 资源，逼着无数业务团队不得不在任务脚本末尾加上 `curl -X POST http://127.0.0.1:15020/quitquitquit` 去强行杀死隔壁的代理容器；可一旦主任务中途异常报错退出了，压根没机会执行到最后那句 `curl`，`Job` Pod 依然会永远挂在 `1/2 Running` 上动弹不得。

第三大故障则是滚动更新时的「优雅停机断网黑洞」。

当 Pod 收到删除指令时，kubelet 会同时向 `spec.containers` 里的所有容器发送 `SIGTERM` 信号。连接较少的 `istio-proxy` 往往在短短几秒的默认排水期结束后就早早退出了，而业务主容器此刻正处于 `preStop` 钩子或最后十几秒的收尾窗口期里，拼命想把内存里最后一笔订单状态回调给远端服务——可惜 `iptables` 规则还在，可 `15001` 后面的 Envoy 进程已经没了，业务容器的收尾出站请求全数坠入黑洞。

为了缓解这三座大山，Istio 过去在社区里打过很多临时补丁，比如在全局配置里打开 `holdApplicationUntilProxyStarts: true`——它的原理是在业务容器里硬塞入一段 `postStart` 生命周期钩子，死循环轮询 `127.0.0.1:15021/healthz/ready` 直到代理就绪。

可这种补丁不仅拖慢启动且依赖业务容器具备 `postStart` 阻塞能力，对于离线 `Job` 无法收敛和停机时双容器同时收到 `SIGTERM` 导致断网这两大难题，依然束手无策。

直到 Kubernetes 在 v1.28 引入 Alpha、v1.29 默认开启 Beta 并在 v1.33 正式 GA 的 KEP-753 原生 Sidecar（Native Sidecar）机制落地，这个困扰了云原生生态整整十年的难题才算从底层编排状态机里被彻底根治。

如果你看过我在 [[云原生/Kubernetes核心原理与架构/03 为什么我们需要 Pod——从进程组、Infra 容器到原生 Sidecar 设计模式|03 为什么我们需要 Pod]] 里对 KEP-753 的底层剖析，就会记得社区非常克制地没有在 Pod 里新加 `spec.sidecars` 字段，因为那会破坏生态里既有的所有准入 Webhook、RBAC 与监控脚本；相反，Kubernetes 允许写在 `spec.initContainers` 里的容器单独声明 `restartPolicy: Always`。

而 Istio 从 1.21 版本起将原生 Sidecar 推进为 Beta 并逐步设为默认开关（控制面参数 `ENABLE_NATIVE_SIDECARS=true`）后，注入进来的 Pod 结构就变成了下面这样（为突出关键字段，以下省略了部分环境变量与卷挂载配置）：

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: order-service-7f9d4
spec:
  terminationGracePeriodSeconds: 60
  initContainers:
  - name: istio-init
    image: docker.io/istio/proxyv2:1.24.1
    args: ["istio-iptables", "-p", "15001", "-z", "15006", "-u", "1337", "-m", "REDIRECT", "-i", "*", "-x", "", "-b", "*", "-d", "15090,15021,15020"]
    securityContext:
      capabilities:
        add: ["NET_ADMIN", "NET_RAW"]
  - name: istio-proxy
    image: docker.io/istio/proxyv2:1.24.1
    restartPolicy: Always
    startupProbe:
      httpGet:
        path: /healthz/ready
        port: 15021
      periodSeconds: 1
      failureThreshold: 30
    readinessProbe:
      httpGet:
        path: /healthz/ready
        port: 15021
      periodSeconds: 2
    resources:
      requests:
        cpu: "100m"
        memory: "128Mi"
  containers:
  - name: order-app
    image: myrepo/order-service:v3.2
    resources:
      requests:
        cpu: "500m"
        memory: "1Gi"
```

读懂这段现代 Istio 注入出来的 Pod YAML 时，你要特别盯住 `initContainers` 里两个容器截然不同的生命周期命运：第一项 `istio-init` 是不带 `restartPolicy` 的普通初始化容器，它必须先跑完 `istio-iptables` 规则写入并 `exit 0` 退出；紧接着 kubelet 拉起第二项 `istio-proxy`，由于它声明了 `restartPolicy: Always`，kubelet 不会等它退出，而是盯紧它的 `startupProbe` 探测 `15021` 端口的 `/healthz/ready`。

只有当 Envoy 完成证书获取、xDS 配置同步并绑定好 `15001` 与 `15006` 监听器返回 `200 OK` 时，kubelet 才会放行并启动 `spec.containers` 里的业务主容器 `order-app`——这就从编排源头彻底消灭了冷启动竞态。

到了运行期和销毁期，原生 Sidecar 更是把时序理得明明白白：运行期如果 `istio-proxy` 意外崩溃，kubelet 会独立原地重启它，同时它的 `readinessProbe` 也会直接决定该 Pod 是否保留在 `EndpointSlice` 中接收流量；如果是离线 `Job`，只要 `order-app` 算完 `exit 0`，kubelet 就自动向 `istio-proxy` 发送 `SIGTERM` 收尾并让整个 Pod 干脆地收敛为 `Completed`。

而在长期服务的滚动缩容期间，kubelet 会执行严格的后进先出（LIFO）逆向优雅停机：先向 `order-app` 发送 `SIGTERM`，耐心等待业务容器在 `terminationGracePeriodSeconds`（本例为 `60` 秒）预算内跑完 `preStop`、处理完存量请求并退出；直到所有业务主容器全部退出之后，kubelet 才会逆序向 `istio-proxy` 发送 `SIGTERM` 完成排水收尾。

需要注意的是，主容器和原生 Sidecar 共享同一个 Pod 的 `terminationGracePeriodSeconds` 总预算窗口。假设你把总预算设成 `60` 秒，而 `order-app` 的 `preStop` 加上优雅排空用掉了 `25` 秒，那么 `istio-proxy` 还剩下充裕的 `35` 秒慢慢收尾存量长连接；可如果 `order-app` 发生了线程死锁耗尽了全部 `60` 秒而被 kubelet 发 `SIGKILL` 强杀，kubelet 仍然会替原生 Sidecar 额外留出大约 `2` 秒的保底优雅退出窗口，再执行最终强制清理。

更进一步说，在 Istio 的代理配置里还可以配合 `EXIT_ON_ZERO_ACTIVE_CONNECTIONS=true` 与 `TERMINATION_DRAIN_DURATION_SECONDS`（默认 `5 秒`）参数：一旦业务容器退干净、Envoy 当前活跃连接数归零，原生 Sidecar 甚至不用傻等排水倒计时结束就会立刻优雅退出，把 Pod 重建和缩容的总耗时压到最低。

反过来，如果你的业务主容器本身是个长期跑着 gRPC 双向流、需要 `30` 秒才能排空连接的重服务，你在打开原生 Sidecar 时也记得同步把 Pod 的 `terminationGracePeriodSeconds` 调宽，否则留给业务容器自己优雅退出的时间窗口会被连带压缩。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant KL as "kubelet"
    participant INIT as "istio-init（普通 Init）"
    participant PROXY as "istio-proxy（原生 Sidecar）"
    participant APP as "order-app（主容器）"

    KL->>INIT: "1. 拉起写入 iptables 15001/15006"
    INIT-->>KL: "2. 写完规则 exit 0 退出"
    KL->>PROXY: "3. 拉起原生 Sidecar（restartPolicy: Always）"
    loop "等待 Envoy 就绪"
        KL->>PROXY: "探测 :15021/healthz/ready"
    end
    PROXY-->>KL: "4. startupProbe 通过，xDS 与证书就绪"
    KL->>APP: "5. 放行拉起业务容器 order-app"
    Note over KL,APP: "运行期：应用出站时 15001 已监听，零启动竞态"
    KL->>APP: "6. Pod 删除：先向业务容器发 SIGTERM"
    APP-->>KL: "7. 业务完成存量请求与 preStop 后退出"
    KL->>PROXY: "8. 逆序向 Sidecar 发 SIGTERM 排水收尾"
    PROXY-->>KL: "9. 刷出遥测与关闭连接后退出"
```

图 3 原生 Sidecar（KEP-753）彻底解决 Istio 启动竞态与逆向优雅停机的生命周期时序

从上图中不难看出，正是 KEP-753 把「辅助先起、业务先退、先起后退」的包夹时序直接写进了 kubelet 原生状态机，Istio 才得以把 `holdApplicationUntilProxyStarts` 和 `quitquitquit` 这些充满补丁味道的变通手段扫进历史。

> [!warning] 注意：原生 Sidecar 改写了 Pod 资源容量账本的叠加规则
> 在采用普通 `spec.containers` 放 Sidecar 时，大家已经习惯把业务容器和代理容器的 `requests` 相加；而在原生 Sidecar 模式下，由于 `istio-proxy` 写在 `initContainers` 里但又常驻不退出，kubelet 与调度器计算 Pod 有效资源请求（Effective Request）时，会将原生 Sidecar 的 `requests` 持续累加在所有后续 Init 容器以及主容器的峰值之上。比如本例中 Pod 有效内存请求为 `128Mi + 1Gi = 1152Mi`，如果集群里还有沿用旧公式自研的配额准入插件，务必要核对一下是否已经升级适配 KEP-753 的资源算账逻辑。

## 适用边界与四笔代价：什么时候不该上服务网格

讲完了服务网格三代演进的必然性、透明流量劫持的精巧机制以及原生 Sidecar 带来的生命周期红利，接下来我们必须把姿态放平，像一位负责任的平台架构师一样，冷静算一算这笔交易背后的全部代价账单。

首先在架构职责边界上，**服务网格处理的是集群内部的「东西向流量」，而不是替代边缘侧的「南北向」API 网关。**

正如我们在 [[云原生/Kubernetes核心原理与架构/17 集群 DNS、Ingress 与 Gateway API——服务发现与南北向流量模型演进|17 集群 DNS、Ingress 与 Gateway API]] 中区分过的，API 网关守护在集群北向入口，负责外部域名 TLS 卸载、WAF 安全防护、公网防刷限流、API 聚合编排以及 OAuth2 令牌交换；而服务网格则像毛细血管一样铺在集群内部的东西向服务之间，负责零信任 mTLS 加密、精细灰度分流与逐跳可观测。

虽然 Istio 自带 Ingress Gateway 可以承担部分入口代理职责，但在大型生产环境里，「入口归专用 API 网关、内部东西向归服务网格」依然是最稳妥的分工模式。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    USER["外部客户端"] -->|"南北向流量（TLS/WAF/鉴权）"| GW["API 网关 / Ingress Gateway"]
    GW -->|"进入网格"| FE_P["frontend Pod<br/>业务容器 + Envoy"]

    subgraph MESH["服务网格东西向治理域（mTLS + 路由 + 观测）"]
        FE_P <-->|"Envoy 到 Envoy"| ORD_P["order Pod<br/>业务容器 + Envoy"]
        ORD_P <-->|"Envoy 到 Envoy"| PAY_P["payment Pod<br/>业务容器 + Envoy"]
    end

    PAY_P -->|"绕过或 L4 直连（建议直连或白名单）"| DB[("MySQL / Redis 数据库")]

    classDef ext fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef mesh fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef db fill:#44475a,stroke:#f1fa8c,color:#f8f8f2

    class USER,GW ext
    class FE_P,ORD_P,PAY_P mesh
    class DB db
```

图 4 南北向 API 网关与东西向服务网格的职责分工及非 HTTP 负载边界

如上图所示，真正被服务网格严丝合缝包裹住的，是内部微服务之间以 HTTP、gRPC 为代表的七层东西向调用；而对于最右侧的 MySQL、Redis、Kafka 等有状态数据中间件，或是对微秒级延迟极其敏感的特定通道，往往需要慎用甚至用网段白名单（`excludeOutboundPorts` 或 `excludeOutboundIPRanges`）绕开七层代理劫持，否则长连接状态、协议握手细节和额外代理队列很容易把数据库访问拖入难以定位的僵局。

把视野再聚焦回 Sidecar 模式自身，哪怕启用了最新的原生 Sidecar，只要每个业务 Pod 旁边依然驻扎着一只 Envoy 进程，这套架构就一定会向你的基础设施收取实打实的四笔工程代价：

第一笔代价是每跳代理引入的确定性尾延迟。

从前面图 2 的路径你已经亲眼看到了，一次原本直接从 `Pod A` 发往 `Pod B` 的普通服务调用，接入 Sidecar 后必须多经历两次 `netfilter` `conntrack` 查询改写、四次本地回环协议栈往返、两次完整的 TCP 与 TLS 会话加解密，以及两次 Envoy 用户态线程的七层 HTTP 解析与路由计算。

单跳通常带来亚毫秒到数毫秒的新增延迟，对于常规 Web 或电商业务几乎无感，但如果你的系统是一条深达十跳的高频内部调用链，或者跑在量化交易、高频实时语音、分布式大模型训练集合通信这类对微秒级延迟锱铢必较的路径上，这笔延迟税乘以跳数后就会在 P99 指标上明显抬头——在 [[云原生/服务网格/07 服务网格的性能开销与Ambient Mesh|07 服务网格的性能开销与Ambient Mesh]] 中，我们会把这笔微秒级耗时以及 Ambient Mesh 如何试图把 Sidecar 拆出业务 Pod 的演进路线拆开细算。

第二笔代价是随 Pod 数量线性膨胀的「底盘资源税」。

每个业务 Pod 塞进一只 Envoy 容器后，单实例通常要消耗 `50 MiB` 到 `150 MiB` 内存以及 `0.05` 到 `0.5` 核 CPU，具体开销主要由四块构成：接收集群拓扑的 xDS 配置快照、按并发度分配的连接池缓冲区、mTLS 会话缓存，以及按服务标签基数增长的统计指标内存。

如果一座生产集群里跑着 `5000` 个业务 Pod，光是为了养活这 `5000` 只旁路代理，集群就得硬生生划出 `250 GiB` 到 `750 GiB` 内存与数百个逻辑 CPU 核心的固定底座预算，而且这笔开销不会因为某个服务深夜流量为零而自动归零。

第三笔代价是急剧拉长的排障链路与全局变更半径。

未引入网格前，一次请求报错 `500` 或超时，工程师只需要看调用方日志、被调方日志以及网络连通性；引入网格后，候选故障域瞬间扩展为「应用代码 → 本地 `iptables`/CNI → 发送端 Envoy → 接收端 Envoy → `istiod` 控制面配置与证书」五层链条。

更现实的一笔运维账是：代理二进制嵌在每个 Pod Spec 里，哪怕只是为了修复一个 Envoy 自身的 CVE 高危漏洞，平台团队也必须推动全集群几千个业务 Pod 走一遍滚动重建。

第四笔代价是高昂的认知负荷与组织协作成本。

服务网格不是装上就能用的傻瓜相机，团队除了要熟练掌握 Kubernetes 的 Pod、Service 和网络排障外，还必须吃透 `VirtualService`、`DestinationRule`、`Sidecar`、`PeerAuthentication` 等一整套 Istio CRD 语义，并且一条写错范围的路由规则就可能引发全命名空间甚至全集群的流量雪崩。

如果没有专门的平台与 SRE 团队接手控制面容量规划、mTLS 证书轮换应急以及网格版本推进，把服务网格强行塞给业务研发团队自己托管，结果往往比继续用胖客户端 SDK 更灾难。

在真实生产环境里落地服务网格之前，我通常建议技术团队先一起回答清五道自检题，然后再决定要不要上车：第一，集群里的微服务是否已经超过几十个，且至少有两三种开发语言在承载核心流量；第二，多语言治理能力参差不齐、SDK 升级螺旋或者内网明文通信的痛点是否已经真实发生，而不是为了追逐时髦概念；第三，按请求权重精细灰度、全网格零信任 mTLS 加密是否是业务或安全部门拍板的刚性需求；第四，团队内部是否已经建立起专职的平台工程师或 SRE 岗位，能够清晰认领控制面 SLA、Sidecar 升级窗口以及故障第一响应责任；第五，核心调用链是否已经用真实流量压测验证过单跳代理延迟，确认这几毫秒增量完全在业务 P99 预算之内。

如果这五道自检题里有三道以上的答案是「否」，最务实的做法就是先把服务网格从近期的架构规划里撤下来，踏踏实实做好基础容器化、统一网关和进程内治理。

此外，在组织协作层面也有一条提前必须划清的责任分界线：控制面 `istiod` 稳定性、Sidecar 注入模板与镜像版本推进、全网格 mTLS 默认基线归平台团队统一负责并保障，而具体的 `VirtualService` 权重切分和业务级接口授权策略则交还给各业务研发团队通过 GitOps 自助声明；一旦半夜发生批量 `503` 告警，一线值班先依据代理响应标志位把问题切分到「网络与边车基础设施层」还是「业务上游语义层」，否则平台团队和业务团队只会在谁该先查日志的扯皮中错失最佳止血窗口。

为了方便你在做技术选型或架构评审时快速对照判断，我把适合上与不适合上 Sidecar 服务网格的五个核心维度整理成了下面这张清单：

| 评估维度 | 适合引入服务网格（Sidecar） | 暂缓或无需引入服务网格 |
| :--- | :--- | :--- |
| 服务规模与语言栈 | 微服务数十至上千个，且至少两三种主流开发语言并存 | 单体或不足十个服务，且全团队统一使用 Java 或 Go 框架 |
| 安全与合规诉求 | 存在明确的零信任合规要求，需要全网格自动 mTLS 与 L7 细粒度鉴权 | 内网已有明确物理或 VPC 隔离边界，暂无强制逐跳强身份认证要求 |
| 流量与灰度复杂度 | 急需按比例权重、请求 Header、流量镜像或故障注入做精细化发布 | Kubernetes 原生 Service 配合入口 Gateway 灰度已完全够用 |
| 核心调用延迟预算 | 常规业务微服务调用，能接受单跳亚毫秒至数毫秒的代理增量延迟 | 高频交易、HPC 或微秒级敏感链路，以及大量直连 MySQL/Redis 的 L4 流量 |
| 平台与 SRE 承接力 | 拥有专职平台工程师或 SRE 团队负责控制面 SLA、升级窗口与一线定域 | 业务团队自行兼职运维集群，尚未完善基础容器化与可观测基建 |

对照上面这张判断表，你可以把一条核心准则记在心里：**服务网格从来不是衡量架构先不先进的标签，而是你在「业务跨语言解耦」与「基础设施底座复杂性」之间做的一笔交换。**

服务间调用关系越呈网状、语言栈越杂、对零信任和精细流控越刚需，把治理下沉到统一基础设施层就越划算；反之，如果一个仅有八个纯 Java 微服务的团队仅仅为了赶时髦而盲目引入整套 Istio，不仅每个月白交一份集群算力税，还会让原本十分钟就能定位完的接口超时变成一场跨越三层网络的抓包噩梦。

## 总结

在今天这篇文章中，我为你详细讲解了服务网格为什么会诞生，以及微服务治理逻辑从业务硬编码、胖客户端 SDK 到同 Pod Sidecar 代理的三代演进逻辑。

回顾全文主线，我们首先看清了一个本质事实：微服务拆分并没有消灭复杂度，只是把原本进程内的函数调用变成了不可靠的跨机网络调用，而以 Spring Cloud、Dubbo 为代表的胖客户端 SDK 虽然封装了单语言内的治理模板，却在多语言混部、依赖升级螺旋与策略漂移这四堵墙面前走到了尽头；随后，服务网格利用 Kubernetes Pod 共享 Network Namespace 的原生底座，靠 `iptables` 在 `15006` 和 `15001` 端口实现透明流量拦截与 `SO_ORIGINAL_DST` 地址还原（并在 Pod 内直接绕过了宿主机上的 `kube-proxy`），终于在不侵入应用代码的前提下把治理能力搬到了旁路代理上；而在 Kubernetes v1.28+ 走向成熟的 KEP-753 原生 Sidecar 机制，又靠 `initContainers` 加 `restartPolicy: Always` 彻底补齐了传统边车长达十年的启动竞态、Job 滞留和停机断网短板。

归根结底，基础设施永远无法凭空消灭复杂度，服务网格做的只是把原本散落在 `N` 个业务代码库里的治理复杂性，归拢为 `1` 份集中在平台层的统一控制与执行成本，并以此换取跨语言一致性与声明式全局管控。而在下一篇文章 [[云原生/服务网格/02 Istio架构——控制面与数据面的职责分离|02 Istio架构——控制面与数据面的职责分离]] 中，我们将顺着这条主线继续向上推进，看看当成千上万只 Envoy 代理守在每个 Pod 旁边之后，Istio 的控制面 `istiod` 到底经历了怎样的架构自我修正，又是如何通过 xDS 协议族实时指挥全集群的数据面代理稳健运转的。

## 参考资料

1. William Morgan, *What's a Service Mesh? And Why Do I Need One?*, Buoyant Blog (2017-04): https://buoyant.io/blog/whats-a-service-mesh-and-why-do-i-need-one
2. Peter Deutsch et al., *Fallacies of Distributed Computing* (1994–1997): https://en.wikipedia.org/wiki/Fallacies_of_distributed_computing
3. Matt Klein, *The Universal Data Plane API* (2017-09): https://blog.envoyproxy.io/the-universal-data-plane-api-d15cec7a
4. Istio Official Documentation, *Traffic Management & Sidecar Injection & Pod Startup*: https://istio.io/latest/docs/ops/configuration/traffic-management/
5. Istio Official Documentation, *Istio CNI & Transparent Traffic Interception*: https://istio.io/latest/docs/setup/additional-setup/cni/
6. Kubernetes Enhancement Proposal KEP-753, *Sidecar Containers*: https://github.com/kubernetes/enhancements/tree/master/keps/sig-node/753-sidecar-containers
7. Istio Official Blog, *Istio Native Sidecars*: https://istio.io/latest/blog/2023/native-sidecars/
