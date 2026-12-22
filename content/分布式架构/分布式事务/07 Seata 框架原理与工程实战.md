---
title: "07 Seata 框架原理与工程实战"
date: 2026-12-21
tags: [分布式事务, 微服务, MySQL]
keywords: [Seata, AT 模式, TCC, Saga, XA, TC, TM, RM, undo_log, 全局锁, 分布式事务]
aliases: [Seata 原理, Seata AT 模式, Seata 工程实战]
---

# 07 Seata 框架原理与工程实战

**摘要：**

在前面的文章里，我们沿着 2PC、TCC、Saga 与消息队列四条路线，分别看清了强一致协议如何把同步阻塞扛在协调者身上，也看清了柔性事务如何把回滚责任推给业务代码。这两类方案之间的缝隙一直存在：2PC 对业务透明，却要求数据库在 Prepare 之后长时间持有行锁；TCC 能把控制权换到业务手里，却要求每个动作都实现 Try、Confirm、Cancel 三个接口，改造成本随着业务规模线性上升。Seata 想回答的正是这个工程问题：有没有一种框架，既保留接近 2PC 的低侵入，又把数据库行锁的持有时间压回本地事务的量级。本文从 TC、TM、RM 三个角色与 XID 传播讲起，拆开 AT 模式用前镜像、后镜像、undo_log 和全局锁拼出的两阶段流程，再沿提交、回滚、超时恢复三条路径推演异常处理，随后比较 XA、TCC、Saga 在同一协调框架下的差异，最后落到 TC 部署、全局锁吞吐、undo_log 膨胀与热点行案例上。读完之后，你应当能回答两个问题：AT 模式为什么能做到加一个注解就获得分布式事务，以及这层自动化究竟替你承担了哪些代价、又把哪些责任留在了业务侧。

## 从一个库存扣减的难题说起：Seata 想填的缝隙

在上一篇文章中，我为你详细讲解了[[分布式架构/分布式事务/06 基于消息队列的最终一致性方案|基于消息队列的最终一致性方案]]，它的核心是把写本地表与发消息绑进同一个本地事务，再由可靠投递把下游逐步推到一致状态。那一类方案适合后续动作可以异步完成的场景，可是当一笔交易要求订单、库存、账户三个服务在很短的时间窗口里一起成功或者一起退回时，异步补偿带来的可见性差异往往不能被业务接受。Seata 就诞生在这个缝隙里，它的目标不是发明一种新的分布式事务理论，而是把 2PC 的协调骨架、TCC 的业务预留、Saga 的状态机补偿这些已经被验证过的思路，收进同一个可以统一部署和统一运维的框架。

先看一个最常见的下单链路：订单服务创建订单，库存服务扣减库存，账户服务扣减余额，这三个动作分别落在三个独立的数据库上。如果没有分布式事务框架，业务代码通常要先调用订单库写入，再通过 RPC 调用库存与账户，任何一步失败都要靠开发者自己写重试、补偿和对账逻辑。使用 Seata 的 AT 模式之后，发起方只需要在入口方法上声明一个全局事务注解，普通业务代码与单库事务看起来几乎没有区别。

```java
@GlobalTransactional(timeoutMills = 30000, name = "place-order")
public void placeOrder(String userId, String productId, int quantity) {
    orderService.createOrder(userId, productId, quantity);
    inventoryService.deductStock(productId, quantity);
    accountService.deductBalance(userId, quantity);
}
```

上面这段代码里，真正新增的只有 `@GlobalTransactional` 这一行注解，方法体里的三个调用仍然是普通的本地服务方法，每个服务内部仍然使用自己的本地事务提交。Seata 在框架层拦截了全局事务的开启、XID 的传播、分支事务的注册以及本地事务提交前后的镜像记录，于是开发者不用手写 Try 和 Cancel，也能在全局失败时把已经提交的本地数据补偿回去；需要明确的是，这种自动化并没有让业务代码与事务语义彻底解耦，库存服务里仍然要关心幂等、并发和热点，只是这些责任从协议层挪到了更靠近业务的位置。

在 Seata 出现之前，同一类问题的常见做法有三条：要么把三个服务的数据源合并成一个，用单库 ACID 事务兜底，代价是拆服务的意义被削弱；要么使用数据库原生 XA，把 Prepare 阶段的锁一直持有到全局提交，吞吐很难支撑高并发交易；要么手写 TCC 或 Saga，把每个动作的预留与补偿都实现一遍，开发与运维成本很高。Seata 的前身是阿里巴巴内部面向电商交易的 TXC 与商业化产品 GTS，2019 年以 Fescar 的名字开源，随后更名为 Seata，并进入 Apache 孵化器与顶级项目序列，这个出身决定了它的设计重心始终放在「让已经在生产上跑着的业务尽量少改代码」这件事上。

从架构位置看，Seata 不是一个新的事务模型，而是已有模型的工程化容器，它把四种模式放在同一套 TC、TM、RM 架构和同一套 XID 传播机制之下，只在分支事务的执行与回滚方式上做区分。AT 模式试图在 2PC 与 TCC 之间找一条中间路线，用框架自动生成的 undo_log 替代业务手写的 Try/Cancel，用 TC 维护的全局锁替代 2PC 中长时间占用的数据库行锁。**AT 模式的本质，是用一份可回滚的镜像日志和一把更粗粒度的全局锁，把分布式回滚从「协议层等待」变成了「业务提交后的补偿」。** 理解了这一点，后面的架构、流程与性能问题就都有了统一的解释框架。

四种模式的定位放在一张表里会更清楚，AT 面向低侵入的普通跨库事务，TCC 面向可预留的高并发热点，Saga 面向多步骤的长流程，XA 面向需要强一致读隔离且并发不极端的场景，它们共享同一套协调体系，但把一致性成本放在了不同的位置。

| 模式 | 第一阶段动作 | 回滚依据 | 业务侵入 | 典型适用场景 |
| :--- | :--- | :--- | :--- | :--- |
| AT | 本地事务直接提交 | undo_log 前后镜像 | 低，代理数据源加注解 | 普通跨库 CRUD、非热点写入 |
| TCC | 业务预留资源 | Cancel 接口 | 高，需写三个方法 | 高并发热点、可冻结库存 |
| Saga | 编排驱动各步骤 | 逆序补偿服务 | 中，需要状态机配置 | 跨多个服务的长流程 |
| XA | 数据库 XA Prepare | 数据库原生回滚 | 低，切换代理模式 | 强一致读、并发不高的账务 |

这张表最有价值的一列是「回滚依据」，AT 与 XA 的回滚由框架和数据库自动完成，TCC 与 Saga 的回滚语义要业务自己定义；换句话说，越靠上的模式越省开发时间，越靠下的模式越能精确控制资源与并发。讲到这里，你可能会问：既然 AT 把回滚做成了自动补偿，它凭什么还能保持相对较好的性能，又会在哪些地方付出代价呢？接下来我们就从 Seata 的三个角色开始，把全局事务的生命周期完整走一遍。

## TC、TM 与 RM：全局事务的边界、执行与协调

Seata 把一次分布式事务拆给三个角色：TC（Transaction Coordinator，事务协调器）是独立部署的 Seata Server，维护全局事务与分支事务的状态，接收 TM 的开启、提交、回滚请求，接收 RM 的分支注册与状态上报；TM（Transaction Manager，事务管理器）运行在发起方应用的 SDK 里，负责界定全局事务的边界并获取全局唯一的事务标识 XID；RM（Resource Manager，资源管理器）运行在每个参与方应用的 SDK 里，负责执行本地事务、向 TC 注册分支、在第二阶段执行提交或回滚。把职责这样切开之后，TM 管边界、RM 管执行、TC 管协调，同一个应用在某次调用里可以是 TM，在另一次调用里又可以是 RM。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph A["应用服务 A（订单服务）"]
        TM["TM<br/>@GlobalTransactional"]
        RMA["RM<br/>数据源代理"]
    end
    subgraph B["应用服务 B（库存服务）"]
        RMB["RM<br/>数据源代理"]
    end
    subgraph C["应用服务 C（账户服务）"]
        RMC["RM<br/>数据源代理"]
    end
    TC["TC（Seata Server）<br/>全局事务状态 + 全局锁"]
    REG["注册中心<br/>Nacos / Eureka / ZooKeeper"]
    STORE["持久化存储<br/>global_table / branch_table / lock_table"]

    TM -->|"1. globalBegin 申请 XID"| TC
    TM -->|"2. globalCommit 或 globalRollback"| TC
    RMA -->|"3. branchRegister"| TC
    RMB -->|"3. branchRegister"| TC
    RMC -->|"3. branchRegister"| TC
    TC -->|"4. 分支提交或回滚指令"| RMA
    TC -->|"4. 分支提交或回滚指令"| RMB
    TC -->|"4. 分支提交或回滚指令"| RMC
    TC --> REG
    TC --> STORE

    classDef tm fill:#ff79c6,stroke:#ff79c6,color:#282a36
    classDef rm fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef tc fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef infra fill:#282a36,stroke:#ffb86c,color:#f8f8f2

    class TM tm
    class RMA,RMB,RMC rm
    class TC tc
    class REG,STORE infra
```

如上图所示，一次全局事务的开启与提交都只经过 TM 与 TC 两个端点，分支的注册与二阶段指令则发生在每个 RM 与 TC 之间，这个三方结构看起来与 2PC 的协调者、参与者模型很像，但它多了一个明确负责事务边界的 TM，并且把协调者的状态持久化成了独立组件。理解了角色的静态分工，接下来要看 XID 是怎么在服务之间流动的：全局事务开启时，TM 从 TC 拿到一个 XID，此后所有参与方执行的 SQL 都必须被关联到这个 XID，框架才能知道哪些本地事务属于同一次全局事务。

在同一个线程的调用链里，XID 保存在 `RootContext` 这个基于 `ThreadLocal` 的上下文里，方法之间传递时自动继承；一旦跨进程调用，Seata 为 Dubbo、Spring Cloud OpenFeign、gRPC 等常用 RPC 框架提供了拦截器，发送请求时把 XID 写入请求头，接收请求时再从请求头取出并绑定到当前线程的 `RootContext` 上。你可以看到，业务方法里完全不需要出现 XID 这个变量，但整条调用链之所以能串起来，靠的正是这些拦截器在背后做了上下文的注入与提取。

```java
// 框架拦截器在接收方做的大致动作（简化示意）
String xid = requestHeader.get("TX_XID");
if (xid != null && RootContext.getXID() == null) {
    RootContext.bind(xid);          // 把上游传来的全局事务上下文绑到当前线程
}
try {
    // 执行真正的业务方法，数据源代理会从这里读取 XID
} finally {
    RootContext.unbind();           // 请求结束时清理上下文，避免线程复用导致串号
}
```

上面这段伪代码说明了两件事：第一，XID 的传播是「线程绑定加请求头传递」的组合，任何绕过框架 RPC 拦截器的调用，例如自建的 HTTP 客户端或者在异步线程池里直接发起调用，都需要手动把 XID 传过去并绑定；第二，绑定与解绑必须成对出现，否则线程池复用线程时会把上一个请求的 XID 带给下一个请求，造成分支注册到错误全局事务的严重故障。需要明确的是，异步线程、定时任务、消息消费这些场景天然没有 RPC 请求头，如果你要在这些场景里加入全局事务，就要自己处理上下文的复制与清理。

XID 之外，TM 与 RM 还会通过基于 Netty 的自定义 RPC 协议与 TC 交换几类消息：TM 发起 `globalBegin`、`globalCommit`、`globalRollback`、`globalStatusReport`，RM 发起 `branchRegister`、`branchReport`、`lockQuery`。一个全局事务的 RPC 次数大致与分支数量成正比，每个分支至少有一次分支注册，遇到需要读隔离的查询还会增加一次全局锁查询，全局层面则有一次开启和一次提交或回滚决策；这也就意味着，减少分支数量、缩短全局事务时长，往往比调整 TC 参数更能直接改善延迟。

TC 内部把一次全局事务拆成 `GlobalSession` 与若干 `BranchSession` 两层结构，前者记录 XID、全局状态、超时时间、发起方与所属事务分组，后者记录分支 ID、资源 ID、分支类型、锁键、分支状态以及第二阶段重试所需的上下文。全局事务的生命周期实际上就是这两个对象在内存与持久化存储之间的状态同步过程，任何一个分支的状态变化都要先写入存储再对外可见，因为 TC 必须在任意一台节点重启后重建出同样的全局视图；理解了这一层，你就能明白为什么数据库模式下 TC 的扩容并不会线性提升吞吐，瓶颈很多时候落在共享存储的写入上。

当分支注册携带的锁键与已有全局锁冲突时，TC 不会把请求挂起在服务端，而是返回锁冲突结果，由 RM 按配置的重试间隔与次数继续尝试，直到拿到锁或者超过重试上限后抛出异常并触发全局回滚。这个设计把等待放在客户端侧，减少了 TC 侧的长连接与排队压力，但也意味着锁冲突率会直接表现为业务线程的阻塞与 RM 的 CPU 消耗；同样地，读隔离场景下的 `lockQuery` 也是一次独立的 RPC，它会根据查询行对应的锁键检查全局锁是否被占用，占用时等待或失败，因此在热点行上开启读隔离会让原本只走数据库的查询多出一层协调开销。

把这些消息按时间顺序串起来，一个全局事务的生命周期可以分成五段。第一段是开启，TM 向 TC 发送 `globalBegin`，TC 生成 XID、创建全局会话并把状态写入持久化存储。第二段是分支执行，业务代码逐个调用参与方，RM 在本地事务提交前向 TC 注册分支并申请所需资源，成功后提交本地事务。第三段是决策，入口方法正常返回时 TM 发起 `globalCommit`，抛出异常时发起 `globalRollback`，TC 把全局状态改成提交中或回滚中。第四段是收尾，TC 向各 RM 下发分支指令，RM 删除 undo_log 或执行反向补偿，并向 TC 上报结果。第五段是超时兜底，如果 TM 在执行期间崩溃、一直没发出决策，TC 会在全局事务超时后主动发起回滚，避免分支永远悬而未决。

这五段流程里最容易被低估的是 TC 的持久化。如果 TC 只把全局事务状态放在内存里，那么它一旦重启，所有进行中的全局事务都会丢失，已经提交的分支无法被通知回滚或清理，undo_log 与全局锁也会长期残留；所以生产环境的 TC 必须把全局事务表、分支表和全局锁表写到可靠的存储里，并在重启后重新装载未完成的会话继续驱动。TC 支持文件、关系型数据库、Redis 三种存储模式，文件模式只适合单机开发，数据库模式把全局事务表、分支表、锁表放在 MySQL 中并借助主从保证可靠性，Redis 模式性能更高但要求 Redis 自身开启持久化并具备高可用，三种模式本质上都在回答同一个问题：协调者的决策记录能不能在故障后找回来。

TC 的高可用不是简单多起几个进程，而是多个 TC 节点共享同一份事务状态存储，并通过注册中心让应用发现可用的 TC 地址。数据库模式下，多个 TC 节点依靠 `lock_table` 的主键或唯一键约束来保证同一把全局锁不会被两个节点同时授予，Redis 模式则依靠原子命令或 Lua 脚本完成互斥；这意味着**TC 集群的可用性最终依赖数据库或 Redis 的可用性**，协调层的单点并没有消失，只是从「单台 TC 进程」转移到了「共享存储」上。我们在 02 篇讨论 2PC 协调者单点时已经看到过同一种结构，Seata 的改进在于把协调状态持久化并支持恢复，而不是消除了对中心化存储的依赖。

到这里，我们应该已经建立起一个完整的全局事务轮廓：TM 负责决定事务何时开始、何时结束，TC 负责记录决定并协调分支，RM 负责在本地执行并保留回滚所需的信息。不过，轮廓还不足以解释 Seata 为什么能对业务代码保持低侵入，真正的魔法发生在 AT 模式的数据源代理与 undo_log 里，接下来我们就把这层代理拆开来看一看。

## AT 模式：用 undo_log 和全局锁换掉业务侵入

AT 模式的核心机制是在 JDBC 层做代理。应用通过 Seata 提供的代理数据源获取连接，连接上的每一次 SQL 执行都会被代理层拦截，代理在原始 SQL 前后补充查询、记录镜像、注册分支、申请全局锁这些动作；因此 AT 模式有一条硬性前提，参与全局事务的所有数据访问都必须经过代理数据源，如果某个工具类、旧代码或中间件自己创建了原生连接，Seata 就看不到那条 SQL，也就无法为它生成回滚信息。配置上通常只需要在 Spring Boot 里声明事务分组与代理模式，框架会通过自动装配把应用的数据源包装起来。

```yaml
seata:
  enabled: true
  application-id: order-service
  tx-service-group: my_tx_group
  data-source-proxy-mode: AT
  service:
    vgroup-mapping:
      my_tx_group: default
```

上面这段配置声明了当前服务所属的事务分组以及使用 AT 代理模式，`vgroup-mapping` 把逻辑上的事务分组映射到 TC 集群的逻辑名，应用启动后会通过配置中心与注册中心找到对应的 TC 地址。需要提醒的是，数据源代理只对经过 Spring 容器的数据源生效，如果你在代码里直接 `new` 了 JDBC 连接，或者使用了绕过 Spring 的第三方组件，就要单独检查它是否真的走了代理。

代理数据源在运行时形成了一条包装链，`DataSourceProxy` 包装真实数据源，`ConnectionProxy` 包装连接，`PreparedStatementProxy` 与 `StatementProxy` 包装语句，调用方看到的仍然是标准 JDBC 接口，但每次 `prepareStatement`、`executeUpdate`、`commit` 都会落到 Seata 的执行器里。本地事务提交时，连接代理会把当前会话中的 `SQLUndoLog` 序列化并写入 `undo_log`，再注册分支、申请锁并提交本地事务；框架对 MyBatis、JPA、Spring JDBC 的支持正是建立在这条标准接口之上，所以只要数据访问最终走的是被代理的 JDBC 连接，框架就能拦截到 SQL，反之就会留下监控盲区。

当一条 `UPDATE inventory SET stock = stock - 1 WHERE id = 'P001'` 被执行时，代理层会先用 SQL 解析器识别出操作类型、表名和主键条件，再在本地事务内查询改动前的数据作为 before image，接着执行原始 SQL，随后再查询改动后的数据作为 after image。对于 `INSERT` 来说 before image 为空、after image 是插入后的行，对于 `DELETE` 来说恰好相反，对于 `UPDATE` 两者都需要保存，因为回滚时既要校验当前数据是否等于 after image，也要用 before image 生成反向更新。

前后镜像会和一串元信息一起被序列化进 `undo_log` 记录，典型的 `rollback_info` 包含分支类型、SQL 类型、表名、schema、前后镜像的行字段以及每列的类型与值；镜像里保存的是被修改行的完整字段，而不是简单的「加回一」这样的业务语义，所以回滚逻辑是数据层面的逆操作，不依赖开发者理解业务。下面给出 `undo_log` 表的建表语句，字段名与 Seata 官方脚本保持一致，生产环境需要在每个参与 AT 全局事务的数据库中创建这张表。

```sql
CREATE TABLE undo_log (
    id            BIGINT       NOT NULL AUTO_INCREMENT COMMENT '自增主键',
    branch_id     BIGINT       NOT NULL COMMENT '分支事务 ID',
    xid           VARCHAR(128) NOT NULL COMMENT '全局事务 ID',
    context       VARCHAR(128) NOT NULL COMMENT '序列化方式与上下文',
    rollback_info LONGBLOB     NOT NULL COMMENT '前后镜像与回滚信息',
    log_status    INT          NOT NULL COMMENT '0 正常，1 全局已完成',
    log_created   DATETIME(6)  NOT NULL COMMENT '创建时间',
    log_modified  DATETIME(6)  NOT NULL COMMENT '修改时间',
    PRIMARY KEY (id),
    UNIQUE KEY ux_undo_log (xid, branch_id)
) ENGINE = InnoDB COMMENT = 'AT 模式回滚日志表';
```

这张表最关键的约束是 `(xid, branch_id)` 上的唯一键，它保证同一个全局事务的同一个分支不会重复登记回滚记录，也方便第二阶段按这两个字段精确定位到要删除或要执行的记录。`log_status` 用来标记这条记录对应的全局事务是否已经完成，异步清理任务可以依据它判断哪些记录已经不再需要长期保留；`rollback_info` 是一个大字段，更新整行的大字段时它会跟着变大，这也是后面讨论 undo_log 膨胀与磁盘占用时绕不开的一层成本。

`rollback_info` 的序列化方式由 `context` 字段记录，常见实现支持 Jackson、Kryo 等序列化器，镜像内容按 SQL 语句逐条保存，每条 `SQLUndoLog` 里又包含 `sqlType`、`tableName`、`beforeImage`、`afterImage` 和行字段列表。镜像保存的是列类型与列值，字符集、时间类型、二进制大字段都要按原类型还原，所以对包含 `TEXT`、`BLOB` 列的表做更新时，undo_log 的体积可能远超原始业务数据；这也是为什么大字段更新、批量更新和不带主键的更新不适合放进 AT 全局事务，它们会把一次普通的行更新放大成可观的日志写入。关于业务库里这些行锁、事务与 MVCC 的细节，可以回看[[中间件/MySQL/MySQL架构与底层原理/00 专栏导览|MySQL 底层原理]]，这里只需要记住 undo_log 永远和业务数据处在同一个本地事务边界内。

现在我们把 AT 模式的第一阶段按顺序走一遍。业务 SQL 进入代理后，代理先解析并查询前镜像，再执行真正的 DML，再查询后镜像，然后把镜像写入 `undo_log`，接着向 TC 注册分支并申请这些行对应的全局锁，最后提交本地事务。因为业务修改与 undo_log 写入发生在同一个本地事务里，所以数据库保证它们要么一起生效，要么一起回滚，不会出现「数据改了但没有回滚记录」的半成品状态。

```mermaid
%%{init: {'theme': 'dracula'}}%%
sequenceDiagram
    participant App as 业务方法
    participant RM as RM 数据源代理
    participant DB as 业务数据库
    participant TC as TC（Seata Server）
    App->>RM: 执行 UPDATE inventory SET stock=stock-1 WHERE id='P001'
    RM->>DB: SELECT 当前行（before image：stock=100）
    RM->>DB: UPDATE inventory SET stock=99 WHERE id='P001'
    RM->>DB: SELECT 当前行（after image：stock=99）
    RM->>DB: INSERT INTO undo_log（前后镜像）
    RM->>TC: branchRegister（xid、resourceId、table、pk、lockKey）
    TC-->>RM: 全局锁授予成功，返回 branchId
    RM->>DB: COMMIT 本地事务（业务修改 + undo_log）
    RM-->>App: 返回本地事务成功
```

如上图所示，第一阶段结束时业务数据已经提交，`stock=99` 对任何读连接都立刻可见，而全局事务还没有结束，这个时间差正是 AT 模式与 XA 最根本的区别。XA 在 Prepare 阶段只是把事务置于准备状态，数据对普通读不可见，行锁也一直被持有；AT 则在第一阶段就把本地事务提交掉，只保留一条 undo_log 和一把 TC 侧的全局锁，数据库行锁的持有时间被压缩到了本地事务内部。**AT 模式用较长的全局锁持有时间，换来了数据库行锁的快速释放，这个交换就是它能支撑高并发普通写入的原因，也是它在热点行上会遇到瓶颈的原因。**

全局锁的粒度是「资源 ID 加表名加主键值」，它保存在 TC 侧而不是业务数据库里，因此对业务库没有额外的锁表压力；当另一个全局事务试图修改同一行时，它的分支注册请求会因为全局锁已被占用而等待或重试，直到前一个全局事务完成第二阶段释放锁。这个机制保证了两个全局事务之间不会出现写写冲突，但它并不阻止绕过 Seata 的普通本地事务直接修改同一行，这也是为什么 AT 模式依赖「所有相关写入口都接入代理」这个前提。如果你对锁粒度、租约与超时的边界感兴趣，可以对照[[分布式架构/分布式锁/08 分布式锁的边界与替代方案|分布式锁的边界与替代方案]]一起看，那里讨论的 fencing token 与租约问题，在 TC 侧全局锁的超时与重试里同样存在。

读隔离是 AT 模式更需要注意的地方。由于第一阶段已经提交，普通 `SELECT` 会读到尚未全局提交的数据，也就是所谓的读未提交；如果持有全局锁的事务随后回滚，这个读到的值就是脏数据。Seata 为需要读隔离的查询提供了两种配合方式：在查询语句上使用 `SELECT ... FOR UPDATE`，代理会在执行前向 TC 查询全局锁并在必要时等待，或者在方法上声明 `@GlobalLock` 来表达对全局锁的关注；这两种方式都会把查询变成需要与 TC 交互的操作，代价是额外的 RPC 与等待延迟。读隔离本质上是在解决[[分布式架构/分布式系统原理与协议/09 分布式系统的一致性模型谱系|一致性模型谱系]]里讨论过的可见性问题，只是 AT 模式把默认级别放在了读未提交，需要业务显式选择更强的语义。

把脏读放到具体场景里会更容易理解：全局事务 A 把商品 P001 的库存从 100 改成 99 并提交了本地事务，此时全局事务还没结束；另一个请求 B 执行普通查询读到 99，并据此向用户展示「仅剩 1 件」；随后 A 因为账户扣款失败回滚，库存恢复成 100，但 B 已经基于 99 做了展示甚至做出了业务判断。这个时间窗口通常只有毫秒到秒级，对展示类查询可以接受，对需要据此做二次写决定的场景则可能造成超卖或误判，所以读隔离要不要开启，取决于读到旧值或未提交值会不会改变后续写操作的结果。

```java
@GlobalLock
@Transactional
public Stock queryStockForUpdate(String productId) {
    // 对应 SQL：SELECT * FROM inventory WHERE id = ? FOR UPDATE
    // 代理会先检查全局锁，再执行数据库查询
    return stockMapper.selectForUpdate(productId);
}
```

上面这个例子展示了读隔离的典型用法，`@GlobalLock` 与方法内的 `FOR UPDATE` 一起告诉框架这条查询需要关心全局锁。需要明确的是，读隔离不是默认生效的，展示库存、列表查询这类可以容忍短暂不一致的场景通常不需要付出这笔成本；而支付校验、库存扣减前的精确判断这类场景，则应显式声明隔离需求，或者在业务层面通过幂等与对账兜底。

AT 模式对 SQL 的支持是有限制的，因为它依赖 SQL 解析器理解操作意图并定位被修改的行。简单的单表 `INSERT`、`UPDATE`、`DELETE`，尤其是通过主键或唯一索引定位行的语句支持得最好；包含复杂多表连接、子查询、函数计算、批量更新多行以及 DDL 的语句，要么很难解析出稳定的前后镜像，要么无法生成可靠的反向 SQL，生产上应当尽量避免把这类语句放进全局事务。至于 Redis、消息发送、HTTP 调用这些非关系型资源，AT 模式根本无法代理，它们需要交给 TCC、Saga 或者消息队列方案处理。

把 AT 模式总结成一句话，就是用「自动镜像记录加全局锁」把补偿逻辑从业务代码里挪到了框架里，但代价是 undo_log 的存储与写入开销、全局锁的协调开销、读隔离的显式声明，以及对数据源代理和简单 SQL 的强依赖。接下来我们要看第二阶段究竟如何处理提交与回滚，以及当 TM、RM 或 TC 在流程中途崩溃时，这套机制是如何恢复的。

## 提交、回滚与恢复：第二阶段到底在做什么

全局事务的决策由 TM 发起，入口方法正常返回时 TM 向 TC 发送 `globalCommit`，方法抛出未处理异常时发送 `globalRollback`；需要明确的是，只有异常真正传播到 `@GlobalTransactional` 所在的方法外层，TM 才能感知到失败，所以业务代码里用 `try-catch` 把远程调用异常吞掉，会让 TM 按成功路径提交全局事务，从而留下部分分支没有完成却无法自动收敛的不一致。

对于提交路径来说，AT 模式的第二阶段非常简单，因为业务数据在第一阶段已经提交，TC 只需要让每个 RM 删除对应的 undo_log 并释放全局锁。TC 在收到 `globalCommit` 后把全局状态改为已提交，然后向各 RM 下发分支提交指令，RM 按 `xid` 与 `branchId` 删除 `undo_log` 记录，删除成功后向 TC 上报分支提交完成，TC 清理全局会话与锁记录。由于提交阶段没有需要反向执行的数据修改，它通常被设计成异步执行，TM 不必等待所有 RM 删除完 undo_log 才拿到成功响应，这也是 AT 模式提交路径比 2PC 轻的重要原因。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    A["TM 发起 globalCommit"] --> B["TC 持久化全局状态：Committed"]
    B --> C["TC 异步下发 branchCommit"]
    C --> D["RM 按 xid + branchId 删除 undo_log"]
    D --> E{"删除是否成功"}
    E -->|"成功"| F["RM 上报 PhaseTwo_Committed"]
    E -->|"失败或 RM 不可用"| G["TC 记录重试，等待下一轮"]
    G --> C
    F --> H["TC 释放全局锁，标记全局完成"]
    H --> I["清理全局事务与分支记录"]

    classDef tm fill:#ff79c6,stroke:#ff79c6,color:#282a36
    classDef tc fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef rm fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef done fill:#282a36,stroke:#ffb86c,color:#f8f8f2

    class A tm
    class B,C,G,H tc
    class D,E,F,I done
```

如上图所示，提交路径的异常处理集中在「删除 undo_log 失败」这一环：如果某个 RM 暂时不可用，TC 会保留全局事务并持续重试下发分支提交，直到成功或者达到配置的最大提交重试时长，因此生产上必须为 TC 配置合理的重试上限与清理策略，并在监控里关注长期处于提交重试状态的事务。只有所有分支都确认完成，TC 才会释放全局锁并清理记录，这保证了正在被其他事务等待的热点行不会因为某个 RM 的故障而永久锁死。

回滚路径比提交复杂得多，因为业务数据已经提交，必须靠 undo_log 反向恢复。TC 收到 `globalRollback` 或超时触发回滚后，把全局状态改为回滚中，向各 RM 下发分支回滚指令；RM 按 `xid` 与 `branchId` 读取 undo_log，取出 before image 与 after image，先查询数据库中当前行的实际值，再把它与 after image 逐字段比较，只有两者一致时才说明这行数据在全局事务提交之后没有被其他事务改过，此时才可以用 before image 构造反向 SQL 恢复数据；如果当前值与 after image 不一致，说明存在旁路修改或并发写入，RM 会拒绝盲目覆盖并上报回滚失败。

这个「先校验再反向执行」的步骤是 AT 模式保证数据安全的关键。假设全局事务 A 把库存从 100 改成 99，提交本地事务后，一个没有接入 Seata 的运维脚本又把库存改成了 90，此时 A 回滚时如果直接把 before image 的 100 写回去，就会把运维脚本的修改覆盖掉；有了 after image 校验，RM 发现当前值 90 与 after image 99 不一致，就会停止自动回滚并留下失败记录，交由人工判断。这也再次说明了 AT 模式的隐含前提：**全局事务期间，被修改的行不能被绕过 Seata 的写入修改，否则自动回滚就会退化成需要人工介入的故障。**

反向 SQL 的生成完全基于镜像内容：对于 `UPDATE`，RM 用 before image 中的主键定位行，把 after image 里被改过的列恢复成 before image 的值；对于 `INSERT`，RM 按主键删除插入的行；对于 `DELETE`，RM 把 before image 重新插回表中。执行完反向 SQL 后，RM 删除对应的 undo_log 并上报 `PhaseTwo_Rollbacked`，TC 收到所有分支的回滚结果后释放全局锁并清理全局会话；如果某个分支回滚失败，TC 会按回滚重试策略反复下发，直到成功或超过最大回滚重试时长。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    S["开始全局事务：Begin"] --> A["分支注册并执行：Active"]
    A -->|"TM 正常提交"| C["Committed"]
    A -->|"TM 捕获异常"| R["Rollbacking"]
    A -->|"全局事务超时"| T["TimeoutRollbacking"]
    C -->|"各分支删除 undo_log 完成"| F["Finished"]
    C -->|"分支提交失败"| CR["CommitRetrying"]
    CR -->|"重试成功"| F
    CR -->|"超过重试上限"| CF["CommitFailed，人工介入"]
    R -->|"各分支反向 SQL 完成"| RB["Rollbacked"]
    T -->|"补偿完成"| RB
    RB --> F
    R -->|"分支回滚失败"| RR["RollbackRetrying"]
    RR -->|"重试成功"| RB
    RR -->|"超过重试上限"| RF["RollbackFailed，人工介入"]

    classDef normal fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef danger fill:#282a36,stroke:#ff5555,color:#f8f8f2
    classDef waiting fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    class S,A,C,F,RB normal
    class CF,RF danger
    class T,CR,RR waiting
```

这张状态图把全局事务的主要状态串了起来，你可以看到正常路径很短，而异常路径几乎都落在「重试」与「人工介入」两个分支上。TC 之所以要持久化状态，正是为了在这些异常路径中重启后还能知道应该继续提交还是继续回滚；如果 TC 崩溃前已经做出了提交决定，恢复后必须继续重试分支提交，不能改判为回滚，否则就会出现一部分分支提交、一部分分支回滚的裂脑结果。这个约束与[[分布式架构/分布式事务/02 2PC 两阶段提交协议深度解析|02 篇]]讨论的 2PC 协调者恢复问题完全一致：**协调者一旦对外宣布了决策，就不能再反悔，恢复过程只能是重放决策而不是重新决策。**

除了正常提交与回滚，还有几条常见的异常路径值得单独说明。第一条是 TM 崩溃，TM 在开启全局事务后还没发出决策就宕机，TC 会在全局事务超时后主动发起回滚，避免分支一直占用全局锁；第二条是 RM 在本地事务提交前崩溃，此时 undo_log 还没有随业务数据一起提交，分支实际上没有生效，TC 下发回滚后 RM 找不到可回滚记录，可以直接按空回滚结束；第三条是 RM 在本地事务提交后、收到第二阶段指令前崩溃，恢复后 TC 会根据持久化的决策重新下发提交或回滚，RM 依据 undo_log 完成清理或补偿。需要注意的是，如果全局事务超时时间设置得太短，正常但耗时的业务可能被 TC 误判为超时并触发回滚，而分支此时还在继续执行，所以超时时间必须大于正常业务链路的耗时上界，并结合最大重试时长一起配置。

超时与执行并发是生产上很隐蔽的一条边界。假设全局事务在 TC 侧的默认超时是 60 秒，而某个分支的本地事务因为锁等待或慢 SQL 执行了 70 秒，TC 在第 60 秒已经把全局状态置为超时回滚并向该 RM 下发回滚，但 RM 的本地事务还没有提交，第二阶段回滚可能找不到 undo_log 或与本地提交交错执行；等本地事务在第 70 秒提交时，业务数据与 undo_log 才真正落库，此时全局事务已经被判定回滚，就会留下需要人工核对的残留。正确做法是让全局事务超时明显大于所有分支的最坏执行时间，把慢查询、外部调用和大批量操作移出全局事务，并在监控上对接近超时的事务提前告警，而不是等 TC 触发回滚后再排查。

TC 重启后的恢复流程也值得走一遍。以数据库模式为例，TC 启动时会把 `global_table` 中未处于终态的全局事务以及对应的 `branch_table` 分支记录加载进内存，对状态为提交中但仍有分支未确认的事务继续下发提交指令，对状态为回滚中或已超时的事务继续下发回滚指令，对处于活跃状态但已经超过超时时间的事务发起超时回滚。这个恢复过程说明全局事务的状态机必须持久化且决策不可逆，也说明生产上不能把 TC 的数据库当成可随意清空的临时库，否则恢复逻辑会失去判断依据。

## TCC、Saga 与 XA：同一套协调框架下的三种执行语义

理解了 AT 模式之后，再看 Seata 支持的另外三种模式，你会发现它们共享同一套 TC、TM、RM 架构，区别只在于分支事务如何执行、失败后如何恢复。[[分布式架构/分布式事务/04 TCC 柔性事务模型原理与实践|TCC 模式]]把两阶段动作交给了业务方法：Try 负责检查并预留资源，Confirm 负责确认使用预留资源，Cancel 负责释放预留资源；在 Seata 里，开发者通过 `@TwoPhaseBusinessAction` 声明一个 TCC 动作，框架会自动处理 XID 传播、分支注册、Confirm 与 Cancel 的调用与重试，但冻结字段的设计、幂等控制以及业务补偿语义仍然需要自己实现。

```java
@TwoPhaseBusinessAction(
    name = "inventoryTccAction",
    commitMethod = "confirm",
    rollbackMethod = "cancel"
)
public interface InventoryTccAction {
    boolean prepare(BusinessActionContext context,
                    @BusinessActionContextParameter(paramName = "productId") String productId,
                    int quantity);

    boolean confirm(BusinessActionContext context);

    boolean cancel(BusinessActionContext context);
}
```

这段接口声明里，`prepare` 对应 Try，`confirm` 对应 Confirm，`cancel` 对应 Cancel，`BusinessActionContext` 会携带 XID、分支 ID 以及通过注解传入的业务参数。TCC 的核心优势是没有 TC 侧的全局锁，资源通过业务字段（例如库存表里的冻结数量）在本地预留，因此高并发热点行可以把「扣减可用库存」变成「增加冻结库存」，不同请求落在不同的更新语义上，避免了 AT 模式中同一行全局锁串行化的问题；代价是业务代码侵入强，而且必须处理幂等、空回滚与悬挂三类经典问题：Cancel 可能因为网络重试被调用多次，Confirm 或 Cancel 可能在 Try 尚未执行时就先到达，Try 也可能在 Cancel 之后才执行，较新版本的 Seata 为 TCC 提供了基于事务控制表的防悬挂与幂等支持，但这些机制只能兜住协议层，冻结金额是否合理、补偿是否完整仍要业务自己保证。

把三类问题落到实现上，幂等要求 Try、Confirm、Cancel 都能承受同一个 `xid` 与 `branchId` 的重复调用，常见做法是以事务控制表记录处理状态，已处理过的请求直接返回成功；空回滚指 Try 因为网络异常根本没有执行，Cancel 却先到了，此时 Cancel 需要识别「没有预留记录」并正常结束，而不是盲目释放不存在的资源；悬挂指 Cancel 先执行完，迟到的 Try 才到达并重新冻结了资源，导致资源永远无法释放，解决办法是在 Try 执行前检查事务控制表中是否已经存在回滚记录，如果存在就拒绝预留。这三种问题在 AT 与 Saga 里以不同形式出现，理解它们之后，你在设计任何需要重试的补偿逻辑时都会更容易判断状态应该存在哪里。

[[分布式架构/分布式事务/05 Saga 长事务编排模式深度解析|Saga 模式]]面向更长的业务流程，它把一次分布式事务拆成一串本地事务步骤，每个步骤都有一个对应的补偿动作，由状态机引擎按配置的流程依次推进，失败时按相反顺序调用已经完成步骤的补偿动作。Seata 的 Saga 模式使用 JSON 格式的状态机定义文件，节点类型包括 `ServiceTask`、`Succeed`、`Fail` 等，`ServiceTask` 通过 `ServiceName` 与 `ServiceMethod` 指定要调用的服务方法，通过 `CompensateState` 指定补偿节点，通过 `Next` 指向下一步，状态机实例的推进记录会被持久化，崩溃恢复后可以接着执行或补偿。

```json
{
  "Name": "CreateOrderSaga",
  "StartState": "CreateOrder",
  "States": {
    "CreateOrder": {
      "Type": "ServiceTask",
      "ServiceName": "orderService",
      "ServiceMethod": "createOrder",
      "CompensateState": "CancelOrder",
      "Next": "DeductInventory"
    },
    "DeductInventory": {
      "Type": "ServiceTask",
      "ServiceName": "inventoryService",
      "ServiceMethod": "deductStock",
      "CompensateState": "RestoreInventory",
      "Next": "ProcessPayment"
    },
    "ProcessPayment": {
      "Type": "ServiceTask",
      "ServiceName": "paymentService",
      "ServiceMethod": "processPayment",
      "Next": "Succeed"
    },
    "Succeed": {"Type": "Succeed"},
    "Fail": {"Type": "Fail"},
    "CancelOrder": {
      "Type": "ServiceTask",
      "ServiceName": "orderService",
      "ServiceMethod": "cancelOrder",
      "Next": "Fail"
    },
    "RestoreInventory": {
      "Type": "ServiceTask",
      "ServiceName": "inventoryService",
      "ServiceMethod": "restoreStock",
      "Next": "CancelOrder"
    }
  }
}
```

这份定义把正向流程与补偿方向都写在了同一份配置里，正向从 `CreateOrder` 走到 `DeductInventory` 再到 `ProcessPayment`，失败时则从 `RestoreInventory` 回到 `CancelOrder`，每一步的补偿节点都是显式声明的。Saga 适合跨多个服务、包含外部调用、耗时较长的流程，它的优势是流程可视化、补偿顺序可审计，并且不要求数据库支持 XA；它的边界在于补偿动作必须幂等且可重入，并且补偿只能做到业务语义上的抵销，无法像数据库回滚那样把中间状态完全抹掉，所以涉及资金、库存的补偿通常还要配合对账和人工核对。

状态机引擎在运行时会为每个实例记录当前节点、已完成的步骤、重试次数与超时时间，节点调用失败时可以按配置的重试策略重试，仍然失败则转入补偿流程，遇到补偿动作本身失败时还会继续重试并记录失败原因。这个设计与工作流引擎的持久化执行很像，区别在于 Saga 的每一步都是已经提交的本地事务，所以它不需要数据库长事务，只需要业务为每个正向动作准备一个语义上可逆的补偿动作；也正因为补偿是业务动作，Saga 更适合订单履约、营销发券、跨系统开户这类步骤多、耗时长的流程，而不适合要求中间状态完全不可见的强一致账务。

XA 模式是 Seata 对数据库原生 XA 协议的封装，应用只需要把数据源代理模式切换成 `XA`，RM 就会通过 `XAConnection` 与 `XAResource` 让数据库执行 Prepare、Commit、Rollback，TC 在其中扮演全局协调者的角色。与传统单机 XA 相比，Seata 的 XA 模式把协调者做成了可持久化、可集群化的 TC，缓解了协调者单点问题；但**XA 的 Prepare 阶段仍然会持有数据库行锁直到第二阶段结束**，所以它在锁持有时间上并不比传统 2PC 更优，只是把协调者的可靠性补上了。XA 适合金融账务、对账这类需要强一致读隔离、并发压力不极端的场景，不适合高并发热点写入。

从数据库侧看，MySQL 的 XA 事务通过 `XA START`、`XA END`、`XA PREPARE`、`XA COMMIT`、`XA ROLLBACK` 等语句驱动，分支在 Prepare 之后处于可恢复状态，连接断开并不会让数据库遗忘这个事务，协调者恢复后可以用同一个 XID 继续提交或回滚。Seata 的 XA 模式把这套原生协议接到了 TC 的统一协调流程里，因此它既保留了数据库对隔离性与原子性的实现，也要求数据库版本、驱动与连接池对 XA 有完整支持；实际落地时要验证连接池在超时、断连、重连时的恢复行为，避免应用侧以为事务已经结束而数据库里还挂着 Prepared 状态的分支。

把四种模式放在一起比较，你会发现它们其实是在同一张取舍表上选择了不同的点：AT 和 XA 都把协调逻辑放在框架里，前者用本地提交换低持锁，后者用长持锁换强一致；TCC 和 Saga 都把业务语义交给开发者，前者适合可预留的资源，后者适合长流程与外部调用。

| 模式 | 一致性强度 | 锁与资源占用 | 回滚方式 | 主要限制 |
| :--- | :--- | :--- | :--- | :--- |
| AT | 最终一致，默认读未提交 | TC 全局锁，业务行锁很短 | undo_log 反向 SQL | 依赖 JDBC 代理与简单 SQL |
| XA | 强一致，数据库隔离级别 | 数据库行锁持续到二阶段 | 数据库原生回滚 | 并发低、连接与锁开销大 |
| TCC | 最终一致，业务隔离 | 业务预留字段，无全局锁 | Cancel 释放预留 | 侵入高，需处理幂等与悬挂 |
| Saga | 最终一致，业务补偿 | 无锁，依赖流程隔离 | 逆序补偿服务 | 补偿非原子，需幂等与对账 |

在同一个应用里，这四种模式可以混用。一个比较务实的落地路径是先用 AT 覆盖普通跨库业务，把入口方法上的事务边界和分支数量控制好；当监控发现某个全局事务的全局锁等待时间明显上升、成为吞吐瓶颈时，再把那个热点分支改造成 TCC，用冻结字段把并发压力从全局锁上移开；当流程中出现跨多个服务的长步骤、外部支付回调或者非数据库资源时，再把这一段交给 Saga 编排；如果某个账务链路明确要求读提交以上的隔离，则单独把那条链路切到 XA。**Seata 提供的不是「一种更好的分布式事务」，而是「按分支选择语义」的统一容器，选型的依据仍然是业务对一致性、并发与改造成本的排序。**

## 部署、性能边界与生产案例：全局锁之外的真实成本

Seata 在生产上最容易出问题的环节，往往不是注解写错，而是对 TC 的部署依赖与全局锁的性能边界估计不足。一个典型的生产拓扑是把 TC 集群部署在与业务应用相同的可用区，TC 通过注册中心暴露地址，应用通过配置中心获取事务分组映射，TC 的全局事务表、分支表、锁表落在高可用的 MySQL 主从上；如果应用跨可用区调用 TC，每次分支注册与锁查询都要多一次跨区往返，而这些往返会被叠加到全局锁的持有时间上，最终转化成业务吞吐的下降。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph APP["应用集群（同可用区）"]
        S1["订单服务<br/>TM + RM"]
        S2["库存服务<br/>RM"]
        S3["账户服务<br/>RM"]
    end
    subgraph TC["Seata TC 集群"]
        T1["TC 节点 1"]
        T2["TC 节点 2"]
        T3["TC 节点 3"]
    end
    REG["注册中心<br/>Nacos / ZooKeeper"]
    DB[("MySQL 主从<br/>global_table / branch_table / lock_table")]
    MON["监控与告警<br/>事务数、锁冲突、重试、超时"]

    S1 -->|"服务发现与配置"| REG
    S2 --> REG
    S3 --> REG
    REG --> TC
    S1 -->|"globalBegin / globalCommit / branchRegister"| TC
    S2 -->|"branchRegister / 二阶段响应"| TC
    S3 -->|"branchRegister / 二阶段响应"| TC
    TC -->|"事务状态与全局锁持久化"| DB
    TC --> MON

    classDef app fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef tc fill:#6272a4,stroke:#bd93f9,color:#f8f8f2
    classDef infra fill:#282a36,stroke:#ffb86c,color:#f8f8f2

    class S1,S2,S3 app
    class T1,T2,T3 tc
    class REG,DB,MON infra
```

如上图所示，TC 集群背后始终连着一个共享存储，数据库一旦抖动，TC 的全局事务创建、分支注册与锁授予都会受影响，所以容量规划不能只看 TC 进程的 CPU，还要看全局事务表与锁表的写入压力以及数据库的可用性。服务端配置里最需要明确的是存储模式与重试上限，下面这段 YAML 是数据库模式的典型配置结构，不同 Seata 版本的字段名可能略有差异，落地时应以所选版本的官方配置为准。

```yaml
seata:
  server:
    port: 8091
  store:
    mode: db
    db:
      driver-class-name: com.mysql.cj.jdbc.Driver
      url: jdbc:mysql://mysql-tc:3306/seata?useUnicode=true&rewriteBatchedStatements=true
      user: seata
      password: ${SEATA_DB_PASSWORD}
      global-table: global_table
      branch-table: branch_table
      lock-table: lock_table
      query-limit: 100
  server:
    max-commit-retry-timeout: 1200000
    max-rollback-retry-timeout: 1200000
```

上面这段配置把事务状态放进 MySQL，并给提交、回滚重试设置了上限，重试上限的意义在于避免一个永远不可达的 RM 让全局事务无限期占用全局锁与存储记录。三种存储模式的选择可以放在一起对照：文件模式性能最好但状态只在本机，节点故障或迁移就会丢失进行中的事务；数据库模式可靠性最好，适合作为生产默认，代价是每次状态读写都走数据库；Redis 模式性能介于两者之间，但必须把 Redis 的持久化与高可用当作硬性前置条件，否则 TC 重启后同样无法恢复。

性能方面，AT 模式相对于普通本地事务多出来的开销集中在三处：每条被代理的 DML 需要额外的前后镜像查询，每次分支需要一次到 TC 的分支注册与全局锁申请，每个全局事务需要一次开启与一次提交或回滚。一个包含三个分支、每个分支配一条更新语句的全局事务，大致会多出三次前镜像查询、三次后镜像查询、三次 undo_log 写入，以及若干次 RPC；在局域网内，这些开销通常表现为几毫秒到十几毫秒的额外延迟，而在跨机房部署下会被网络往返成倍放大。这也解释了为什么缩短全局事务时长、减少分支数量是最有效的优化方向。

不过，AT 模式真正的吞吐天花板在全局锁。设某一行上的全局锁从第一阶段申请成功一直持有到第二阶段完成，单次持有时长为 T 毫秒，那么这一行上的全局事务只能串行执行，单行吞吐上限约为 `1000 / T` 次每秒；如果 T 为 10 毫秒，单行上限约 100 TPS，如果跨可用区或分支较多导致 T 升到 50 毫秒，上限就只剩 20 TPS。把 T 拆开看，它包含 TM 到 TC 的开启往返、各分支的注册与锁查询往返、业务本地事务的耗时以及第二阶段释放锁的延迟，所以网络距离、分支数量和锁冲突率都会直接反映在这个公式里。

容量估算同样可以按分支与事务量做一遍。假设应用峰值每秒发起 1000 个全局事务，每个事务平均 3 个分支，那么 TC 每秒要处理约 3000 次分支注册，数据库模式下对应数千次锁表写入与事务状态更新；如果每个分支还带有读隔离的 `lockQuery`，RPC 次数与 TC 的 CPU 消耗还会继续上升。做容量规划时，应把「全局事务 QPS × 分支数」换算成 TC 的 RPC QPS 与存储写入 QPS，再结合 TC 节点数、数据库连接池和网络 RTT 估算可承载的上限，并用压测验证全局锁冲突率上升时的尾延迟，而不是只看 TC 进程的空闲 CPU。

生产上的第一个典型案例是秒杀或抢购场景里的热点库存行。某交易系统的库存服务对同一商品只有一个库存行，日常 QPS 不高时 AT 模式运行平稳，大促时全局事务量涨到每秒上千次，所有事务都在争抢 `inventory.P001` 这一行的全局锁，等待队列迅速变长，大量分支在重试中耗尽超时时间并触发全局回滚，回滚又进一步拉长锁持有时间，最终形成重试风暴。排查时可以从 TC 日志与指标里看到全局锁冲突率和二阶段回滚数同时上升，而数据库 CPU 并不高，这说明瓶颈不在数据库，而在 TC 侧的串行化。常见的治理办法有三条：一是把热点库存拆成多个桶，每个桶对应一行库存，全局事务按用户或订单哈希落到不同桶上，从根本上分散全局锁；二是把库存扣减改造成 TCC，用冻结字段承接并发，避免 TC 全局锁；三是把极热商品的扣减前置到 Redis 或内存队列，再用异步消息落库，并对账兜底。

第二个典型案例是全局锁死锁。全局事务 A 先申请库存行 `inventory.P001` 的锁，再申请账户行 `account.U001` 的锁；全局事务 B 的顺序恰好相反，先拿到 `account.U001` 再申请 `inventory.P001`。两个事务互相等待对方已经持有的全局锁，最终只能依靠事务超时触发回滚来打破僵局；死锁本身不会永久持续，但大量超时回滚会浪费资源并让上游看到抖动。解决办法与单机数据库的经典办法一致，让所有全局事务按统一的资源顺序加锁，或者把两个操作合并到一个服务里用本地事务完成，减少跨分支的交叉持锁。

第三个典型案例是 undo_log 膨胀。某系统在一次大促后发现业务库的 `undo_log` 表涨到了几千万行，磁盘使用率持续攀升，回滚时的查询也越来越慢；排查发现二阶段提交的删除动作在 TC 负载高时出现积压，而运维又不敢直接清表，因为担心删掉尚未完成回滚的记录。正确的治理方式是区分记录的 `log_status`，只清理那些全局事务已经完成、且超过安全保留窗口的旧记录，同时给 `undo_log` 的行数与磁盘占用建立监控，给 TC 的重试上限和 RM 的可用性做容量规划；千万不要在全局事务仍然活跃时手工删除 `log_status = 0` 的记录，否则一旦触发回滚，RM 就会因为找不到镜像而无法恢复数据。**清理 undo_log 必须区分 log_status，活跃事务的记录不能手工删除。**

```sql
-- 观察长期未完成与已完成待清理的回滚记录规模
SELECT log_status, COUNT(*) AS rows_cnt,
       MIN(log_modified) AS oldest, MAX(log_modified) AS newest
FROM undo_log
GROUP BY log_status;

-- 仅清理已全局完成且超过保留窗口的历史记录，执行前先评估保留期
DELETE FROM undo_log
WHERE log_status = 1
  AND log_modified < NOW() - INTERVAL 7 DAY
LIMIT 1000;
```

上面两段 SQL 展示的是排查与清理时的观察口径，`log_status = 0` 的记录对应尚未全局结束的分支，必须保留到全局决策完成并能安全回滚为止；`log_status = 1` 的记录已经不需要再被回滚，清理前仍要确认业务对最长恢复时间的要求。除了膨胀问题，旁路修改也是 AT 模式的常见故障源：运维脚本直接改库存、旧系统绕过代理写同一行、或者应用里某个工具类自建连接，都会让回滚时的镜像校验失败；这类问题的治理重点不在框架参数，而在收口所有写入口，并在监控上对回滚失败与校验失败做告警。

最后一个常见问题是异常处理不当。如果入口方法里用 `try-catch` 包住了远程调用，却没有把异常继续抛出，TM 收不到失败信号，会按成功路径发起提交；如果分支本身已经因为本地异常回滚，全局提交与分支状态就会产生矛盾，后续只能靠人工对账修复。类似的还有事务方法里包含长时间的外部调用、在全局事务里做批量导入、以及把只读查询也放进全局事务，这些做法都会拉长全局锁的持有时间。**把这些边界归纳起来，AT 模式的调优顺序应当是先改业务边界，再改热点分布，最后才考虑框架参数**，顺序反过来，往往只是在给一个被业务设计放大的问题换更贵的硬件。

可观测性方面，生产上至少要盯住四组信号：TC 的全局事务开启、提交、回滚速率，分支注册与锁冲突的次数，提交与回滚重试的队列长度，以及超时回滚与最终失败的数量；应用侧则要关注 `@GlobalTransactional` 方法的耗时分布、全局锁等待时间、undo_log 写入延迟和回滚校验失败的日志。把这些指标与业务订单量、热点商品流量放在同一条时间线上，你才能区分一次抖动到底是 TC 存储慢了、网络远了、热点集中了，还是某个旁路脚本在破坏镜像一致性；只看错误日志或数据库 CPU，往往会把协调层的问题误判成业务层的问题。

讲到这里，关于 Seata 的机制与工程边界已经比较完整了：它用 TC、TM、RM 三角色把全局协调集中起来，用 AT 模式的 undo_log 与全局锁换取了低侵入和较短的行锁持有时间，又在 TCC、Saga、XA 三种模式里保留了应对热点、长流程和强一致需求的选择。不过，当数据规模从几行订单变成亿级数据、写入目标从 MySQL 变成 HDFS 与对象存储时，事务语义还会发生一次更大的形变，这正是[[分布式架构/分布式事务/08 分布式事务在大数据场景下的实践|下一篇]]要讨论的大数据场景。

## 总结

在今天这篇文章中，我为你详细讲解了 Seata 的整体架构与四种事务模式，重点拆开了 AT 模式的完整链路。我们从订单、库存、账户三个服务的跨库下单场景出发，看到 2PC 的长持锁、TCC 的高侵入与 Saga 的补偿复杂度之间留下的工程缝隙，也看到 Seata 如何用 TC、TM、RM 三个角色和 XID 传播机制把全局事务的边界、执行与协调分开。沿着第一阶段、提交、回滚和恢复四条路径，我们看到 AT 模式把业务修改与 undo_log 放在同一个本地事务里提交，用前后镜像完成数据级补偿，用 TC 侧的全局锁防止全局事务之间的写写冲突，代价则是读隔离需要显式声明、回滚依赖镜像校验、性能受热点行全局锁约束。

**Seata 的本质，是用统一协调框架把多种事务模式工程化，让开发者按场景选择分支语义。** AT 适合普通跨库业务，TCC 适合可预留的热点资源，Saga 适合长流程与外部调用，XA 适合并发不高但要求强一致的场景；无论选择哪一种，框架降低的只是协议脚手架的复杂度，事务边界设计、幂等与补偿语义、全局锁容量、undo_log 治理以及旁路写入口的收口，仍然要由使用者自己负责。理解这一点，你在遇到全局锁等待、回滚校验失败、undo_log 膨胀这些生产问题时，就不会把它们当成框架的偶发缺陷，而会回到机制本身去寻找边界。

在下一篇文章中，我会把视角从微服务架构转到大数据场景，看一看批处理与流处理如何在没有 XA、没有长事务的前提下重建一致性语义。我们会讨论 Hive ACID 的 delta 目录与 Compaction、数据湖表格式如何用元数据快照替代原地修改、Flink Checkpoint 与两阶段提交 Sink 如何把提交决策绑定到快照、Kafka 的事务与幂等生产者如何实现消费端到端 Exactly-Once，以及跨系统链路里调度依赖、幂等写入与对账如何组成最后一道防线。

## 参考资料

1. Apache Seata 官方文档：什么是 Seata. https://seata.apache.org/zh-cn/docs/overview/what-is-seata
2. Apache Seata 官方文档：AT 模式. https://seata.apache.org/zh-cn/docs/dev/mode/at-mode
3. Apache Seata 官方文档：TCC 模式. https://seata.apache.org/zh-cn/docs/dev/mode/tcc-mode
4. Apache Seata 官方文档：Saga 模式. https://seata.apache.org/zh-cn/docs/dev/mode/saga-mode
5. Apache Seata 官方文档：XA 模式. https://seata.apache.org/zh-cn/docs/dev/mode/xa-mode
6. Apache Seata 源码仓库. https://github.com/apache/incubator-seata
7. Mohan, C., et al. (1992). ARIES: A Transaction Recovery Method Supporting Fine-Granularity Locking and Partial Rollbacks Using Write-Ahead Logging. ACM Transactions on Database Systems, 17(1), 94–162.
8. Gray, J., & Reuter, A. (1993). Transaction Processing: Concepts and Techniques. Morgan Kaufmann.
