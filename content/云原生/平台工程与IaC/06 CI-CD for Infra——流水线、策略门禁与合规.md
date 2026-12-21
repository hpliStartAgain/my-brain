---
title: "06 CI-CD for Infra——流水线、策略门禁与合规"
date: 2026-12-16
tags: [云原生, 运维, SRE, 软件架构, 安全]
keywords: [CI-CD for Infra, Policy as Code, OPA, Rego, Gatekeeper, Kyverno, ValidatingAdmissionPolicy, CEL, Conftest, plan与apply绑定, OIDC联邦, 四层隔离, 审批分层]
aliases: [基础设施CI-CD, 策略门禁, Policy as Code, IaC合规]
---

# 06 CI-CD for Infra——流水线、策略门禁与合规

**摘要：**

把应用流水线原样搬到基础设施仓库上，加完 lint 和一人审批，却依然拦不住删库、改错子网和安全组对全网放行——根源在于两类变更并不对称：应用变更的失败单位是一个可再生的服务实例，而基础设施变更的失败单位是整个环境。本文沿着「五处结构不对称与五段执行骨架 → OPA/Rego 读计划 JSON 与五类策略门禁 → 从 CI 左移到 API Server 的 Gatekeeper、Kyverno 与原生 CEL 准入衔接 → 分层审批、四层凭据隔离与多环境晋升 → 六类证据、三层回滚与五级平台路线图」这条主线，完整讲透基础设施交付防线的设计逻辑。文章先剖析为什么 `plan` 与 `apply` 必须绑定同一份敏感产物以及时间、分支、身份、并发四种断裂形态，解释 `-target` 与部分失败重跑为何会撕裂状态；随后以 Rego 1.0 单元测试、OPA Gatekeeper `ConstraintTemplate`、Kyverno `ClusterPolicy` 与 Kubernetes v1.30+ 原生 `ValidatingAdmissionPolicy`（CEL）串联起「流水线预审 + 集群终审」同源双道防线，揭开外置 Webhook 锁死集群的风险与进程内 CEL 的解法；最后给出 OIDC 信任策略 JSON、六条凭据泄露路径、审批疲劳算账、六类变更证据、三层回滚边界与五级成熟度升级判据，补齐平台工程生产变更治理与合规审计的最后一道防线。

## 为什么应用流水线抄不到基础设施上：五处不对称与五段执行骨架

今天我和你分享的主题是：面向基础设施的 CI/CD（CI/CD for Infra），以及如何用五段流水线、策略门禁与四层凭据隔离守住整个生产环境的爆炸半径。

在上一篇文章中，我为你详细讲解了 [[云原生/平台工程与IaC/05 渐进式交付——Canary、蓝绿与 Feature Flag|渐进式交付]]，并在文末特意点出了一个硬边界：基础设施变更不能按「1% 请求流量」切分，只能靠故障域分环、策略门禁和可回滚设计来降低风险。

不过，很多团队在搭建基础设施仓库流水线时，最省事的直觉往往是把业务微服务的模板直接复制一份：改个 Git 仓库地址、加上 `terraform fmt`、配一条「合并前需一人 approve」，看起来就已经很规范了。

可只要跑上半年你就会发现，这道门禁拦住的全是缩进和命名，真正致命的那一类变更——误删生产数据库、把承载节点池的子网网段改大触发重建、给公网安全组放开 `22` 端口——依然畅通无阻地穿过流水线。

为什么会这样呢？我们可以用一个非常直观的比喻来看穿本质：应用变更像是给房间换一只灯泡，灯坏了拧下来换掉，房间里其他电器丝毫不受影响；而基础设施变更像是改造整栋楼的配电箱，合闸错了不是一间房断电，而是整层楼同时失电，而且接错之后想改回去还得再断一次电。

**基础设施门禁的密度必须与失败单位、验证难度和恢复耗时成正比，而不是与团队流程复杂度成正比。**

如果把这种不对称逐条拆开，会得到五条硬约束，每一条都对应着一种完全不同的门禁形态：

1. 不可逆性：应用侧删掉一个 Pod 或 Deployment，控制器转眼就能按镜像重建出等价副本；基础设施侧删掉的是数据库、对象存储桶、KMS 密钥、卷快照或 DNS 区域，重建出来的只是同名空壳，里面的数据永远不会自己回来。更隐蔽的是「属性替换」，比如修改某些不可变字段会触发先删后建，规划文本里平淡的一行摘要，背后可能就是一次数据盘清空。
2. 爆炸半径（Blast Radius）：应用变更的影响沿着调用链传播，通常有界；但 VPC 网段、路由表、安全组、NAT、IAM 策略是所有服务的公共地基。举个例子，把子网掩码从 `/24` 改成 `/22` 听起来只是「扩大地址池」，但在多数云平台上子网 CIDR 创建后不可原地修改，工具会把它翻译成「销毁旧子网再新建」，挂在上面的集群节点和负载均衡器瞬间就会断网。
3. 验证难度：应用拥有单元测试、集成测试、本地容器和流量灰度四层阶梯；基础设施长期以来只能跑一遍 `plan`，靠人眼扫输出判断对错。偏偏正如我在 [[云原生/平台工程与IaC/02 Terraform 深度——状态、Provider 与模块化|Terraform 状态与模块化]] 里剖析过的，未刷新状态、Provider 未读回字段或 `ignore_changes` 都会造成 `plan` 的假阴性——「无变化」并不等于真实世界没有变。
4. 变更频率低：业务服务每天发布几十次，团队早已练出了回滚和排障的肌肉记忆；基础设施核心层一年可能只动三五次，两次操作之间连工具小版本行为变化和那张隐藏的依赖图都忘得差不多了，因此必须把步骤固化成流水线、把判断写成策略代码。
5. 审批人稀缺：懂某个业务服务的开发可能有一二十位，但真正懂云账号模型、网段规划、IAM 信任边界和合规条款的专家往往只有两三个人，而且执行者经常就是评审者本人。如果所有琐碎改动都塞给这几个人，审批很快就会退化成只看标题点同意的橡皮章。

认清这五处不对称之后，一条合格的基础设施流水线骨架就自然浮现出来了——它必须被严谨地拆成五段：静态检查（约 `20` 至 `60` 秒）、计划生成（`1` 至 `3` 分钟）、策略门禁（`5` 至 `20` 秒）、人工分层审批（`30` 分钟至数小时），以及执行变更（`2` 至 `10` 分钟）。

排序的逻辑只有两条：越便宜、越不需要凭据的检查放越前面，而真正固定住「将要发生什么」的计划产物，必须生成在策略门禁和人工审批之前，并在执行阶段原封不动地复用同一份产物。

把第一段静态检查也顺带说透：它检查的是源码本身，不接触云 API、也不需要任何生产凭据，通常几十秒就能跑完并返回结果，包括格式校验（`terraform fmt -check`）、语法验证（`terraform validate`）、静态分析（`tflint` 检查废弃参数）和配置扫描（如 `trivy config` 检查公开存储桶或未加密磁盘）。绝不要给第一段加「允许失败但继续」的开关，更要清楚它的局限——静态扫描看不见外部传入的 `tfvars`、模块默认参数展开以及远端现状。

更进一步，如果你把所有工具链放在一起看，静态检查阶段还承担着「快速消除低级错误、保护状态锁与云 API 配额」的职责：在动辄十几个团队并行提 PR 的大仓里，让一个少了右花括号或者写错了实例类型拼写的提交去触发远端 `terraform plan`，不仅浪费几分钟云 API 调用时间，还可能无谓地触发限流并堵住真正需要执行的生产变更排队。

同样地，第二段生成计划产物时还要严格区分「敏感明文」与「摘要视图」两个安全层级：完整的二进制 `tfplan` 往往包含数据库初始密码、私钥证书或远端读回的 Secret 明文，必须存进启用了服务端加密、仅允许执行作业读取且带短 TTL（例如 `24` 小时自动销毁）的受控产物桶里；而贴到 PR 评论里给业务研发和审批人阅读的 `plan.txt` 摘要，则必须经过敏感字段脱敏过滤，绝不能让一次正常评审演变成明文密钥广播现场。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    PR["提交与 PR 触发"] --> S1["1. 静态检查<br/>fmt / validate / lint / 扫描"]
    S1 --> S2["2. 计划生成<br/>terraform plan -out=tfplan"]
    S2 --> ART[("不可变计划产物<br/>tfplan + plan.json + 哈希")]
    ART --> S3["3. 策略门禁<br/>OPA / Conftest 读 JSON"]
    S3 --> S4["4. 分层审批<br/>审批记录绑定计划哈希"]
    S4 --> S5["5. 执行变更<br/>terraform apply tfplan"]
    ART -.->|"严禁重算计划"| S5
    S5 --> EV[("六类变更证据归档<br/>快照 / 输出 / 判定报告")]

    classDef st fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef art fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef endn fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class PR,S1,S2,S3,S4,S5 st
    class ART art
    class EV endn
```

图 1 以单份不可变计划产物为枢纽的基础设施五段流水线

如上图所示，中间那份 `tfplan` 二进制产物与它导出的 `plan.json` 同时被三处引用：策略引擎读它做机械判定，审批人看它确认影响范围，执行作业直接拿它落地变更。

下面这三条标准命令是第二段与第五段衔接的正确写法：

```bash
# 第二段：生成二进制计划文件并导出结构化 JSON 与人类可读摘要
$ terraform plan -input=false -detailed-exitcode -out=tfplan
$ terraform show -json tfplan > plan.json
$ terraform show tfplan > plan.txt

# 第五段：直接执行已审批的同一份计划文件（不得再传 -var 或 -target）
$ terraform apply -input=false tfplan
```

这里有三个极易踩坑的细节必须交代清楚：第一，`-detailed-exitcode` 让无差异返回 `0`、执行出错返回 `1`、存在合法变更返回 `2`，流水线脚本绝不能把退出码 `2` 当成失败拦截掉；第二，`tfplan` 二进制文件内部往往藏着明文密码、数据库初始口令等敏感属性，它的存储访问控制必须与状态文件同级保密，严禁作为公开构建产物长期保留；第三，一旦第五段执行中途失败（例如同时新建子网、安全组、缓存集群与 RDS 实例，前三个创建成功而第四个因配额不足报错 `LimitExceeded`），此时远端状态版本号已经推进，前三个资源已经真实存在于云端并被写进了 `tfstate`——你既不能像数据库事务那样整体回滚到执行前，也绝不能重跑同一份已经因状态校验不匹配而失效的旧 `tfplan`（Terraform 会报计划已过期并拒绝执行），唯一正确的续做方式是基于新状态重新走一遍「生成计划 → 策略门禁 → 审批 → 执行」。

同样的道理，还要严禁在生产流水线里随意开放 `-target` 参数：它虽然能让人临时只变更某一个资源来绕过报错或缓慢的刷新，但同时切断了完整依赖图与策略校验视野，久而久之会让未勾选的关联资源静默滞后甚至引发隐蔽的漂移堆积。

另外，建议把下面四条绑定参数写进你的流水线硬约束里：计划有效期按风险分级设在 `2` 小时（高危）至 `24` 小时（低危）以内，过期必须重新生成计划；生产环境每条状态线的并发流水线数严格限制为 `1`，避免状态锁争用和计划互相失效；严禁跨环境复用同一份 `tfplan` 产物；审批记录必须直接绑定 `tfplan` 的 SHA256 哈希和产物链接，而不是仅记一个口头工单号。

还要特别警惕四种会悄悄切断「计划与执行绑定」的断裂形态：

- 时间断裂：计划生成后搁置了大半天，期间其他变更修改了同一份状态；如果为了省事在执行段重新跑一次 `terraform plan && terraform apply`，就会变成「审批看的是旧 A，实际写入的是新 B」。
- 分支断裂：在 PR 分支生成计划，却在合并后的 `main` 分支重新执行，中间夹杂着其他合并修改，变量默认值可能早已不同。
- 身份断裂：计划用只读角色生成，执行用可写角色运行，两个角色能看到的属性范围不同，某些原本已知的值在执行时可能变成意外值。
- 并发断裂：缺少统一的锁机制导致计划阶段无锁、执行阶段撞锁，因此建议生产环境并发流水线数严格限制为 `1`，计划有效期按风险分级设在 `2` 小时（高危）至 `24` 小时（低危）以内。

## 策略门禁必须读计划而不是源码：OPA/Rego、五类拦截与三个反模式

把五段骨架搭起来后，最核心的防线就在第三段——策略即代码（Policy as Code）。

不过在动手写第一条规则之前，我必须先纠正一个流传最广的误区：**针对基础设施的策略门禁，主输入必须是计划的结构化 JSON 输出，而绝不能仅仅扫描 HCL 或原始 YAML 源码。**

为什么源码检查靠不住呢？因为在源码和最终真实变更之间，至少隔着五层求值转换：`tfvars` 变量覆盖、模块输入输出传递、`count` / `for_each` 动态展开、Provider 默认值补齐，以及针对远端已存在对象的属性读回。

举个最直观的例子：你在 HCL 里删掉了一个 `aws_db_instance` 代码块，静态源码扫描眼里看到的只是「文件少了 15 行文本，语法完全合规，安全问题为零」；但展开后的 `plan.json` 里却清清楚楚躺着一条 `actions: ["delete"]` 的高危记录。

同样地，某些属性没写不代表它是安全的，Provider 可能会在计划阶段自动补上一个等价于允许全网访问的默认值。下面这段裁剪自真实格式的 `plan.json`，标出了策略引擎真正要盯住的关键结构：

```json
{
  "resource_changes": [
    {
      "address": "aws_db_instance.orders",
      "type": "aws_db_instance",
      "change": {
        "actions": ["delete"],
        "before": { "engine": "postgres", "instance_class": "db.r6g.xlarge" },
        "after": null
      }
    },
    {
      "address": "aws_security_group.api",
      "type": "aws_security_group",
      "change": {
        "actions": ["update"],
        "before": { "ingress": [] },
        "after": { "ingress": [{ "cidr_blocks": ["0.0.0.0/0"], "from_port": 443 }] }
      }
    },
    {
      "address": "aws_subnet.app_primary",
      "type": "aws_subnet",
      "change": {
        "actions": ["delete", "create"],
        "before": { "cidr_block": "10.20.1.0/24" },
        "after": { "cidr_block": "10.20.0.0/22" }
      }
    }
  ]
}
```

请重点看第三条 `aws_subnet.app_primary` 的 `actions` 数组：它的值是 `["delete", "create"]`，表示先删后建的破坏性替换；如果是 `["create", "delete"]`，则表示先建后删（相对更安全）。完整的 `actions` 取值集合还包括 `["no-op"]`（无变更）、`["create"]`（纯新建）、`["read"]`（数据源只读）、`["update"]`（原地更新）与 `["delete"]`（纯销毁）；只靠文本正则去 `grep replace` 很容易漏判或误判，唯有直接检查 `actions` 集合里的元素与顺序才能稳稳抓住真相。同时，当 `plan.json` 某个资源里出现大量 `after_unknown` 未知值标记时（例如依赖新建资源的输出 ID），策略引擎无法判定这些属性是否安全，流水线应当自动提高人工审批权重。

明确了输入源之后，策略门禁要拦的目标其实收敛得非常快，归根结底就五类，而且它们必须遵守「不可逆的先判」这个严格优先级：

1. 破坏性变更（最高优先）：识别 `delete` 与替换动作，一旦触及数据库、对象存储桶、KMS 密钥、VPC 子网、DNS 区域等不可再生类型，立即拒绝并强制升级为双人高危审批；同时可以按环境或临时资源标签放行正常测试清理，防止第一周就被抱怨淹没。
2. 合规约束（硬约束）：把审计要求翻译成属性断言，比如必填责任人标签、允许部署的区域列表、存储与数据库加密必须开启。合规规则的维护成本在于属性名可能随 Provider 升级而改变，因此规则集必须明确责任人，而且要「少而硬」——命中即拒绝，不设「警告但放行」，避免把专业合规判断甩锅给理解条款更少的审批人。
3. 安全约束（粗筛）：拦截安全组对 `0.0.0.0/0` 开放高危端口、公开存储桶、IAM 通配权限 `*:*` 和关闭审计日志。但必须坦率承认，静态断言拦不住「只读前缀 + 可改策略」这类权限组合提权，后者需要靠账号边界设计或权限图分析解决。
4. 成本约束（软约束）：结合规格白名单、数量上限和单价估算表（例如 Infracost）在计划阶段而不是出账单时拦截失控扩容。跨区域单价表很难精确计费，更适合充当数量级提醒，按「告警 → 审批 → 架构评审」分级，而不是动辄硬拒绝逼着团队到处加豁免标签。
5. 变更窗口（时间约束）：限定生产高危变更只能在工作日特定时段推进，大促与财务结算期冻结。窗口切得太窄会逼得紧急修复绕开流程，切得太宽则形同虚设；在 Kubernetes 侧可以直接对照 Argo CD 的 `SyncWindows` 定义（按 cron 表达式限制允许或拒绝时段）：

```yaml
# Argo CD AppProject 中的变更窗口约束示例（prod 环境仅允许工作日白天同步）
syncWindows:
  - kind: allow
    schedule: "0 9 * * 1-5"
    duration: 9h
    applications: ["orders-*"]
    namespaces: ["orders"]
  - kind: deny
    schedule: "0 0 11 11 *"
    duration: 24h
    clusters: ["*"]
```

可以看到，第一条放行工作日 `09:00` 起 `9` 小时内的常规发布，第二条则在双十一大促当天全天冻结非紧急同步，把「什么时候允许变更」从口头通知变成了控制面强制约束。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    IN["输入：plan.json + 流水线环境上下文"] --> WIN{"处于允许的变更窗口内？"}
    WIN -->|"否"| W_DENY["拒绝执行，或转入紧急 break-glass 流程"]
    WIN -->|"是"| DEST{"actions 包含 delete 或替换<br/>且涉及不可再生资源？"}
    DEST -->|"是"| D_STOP["立即终止常规流<br/>升级为双人高危审批"]
    DEST -->|"否"| CHK{"合规 / 安全 / 成本断言"}
    CHK -->|"命中硬拒绝规则"| C_DENY["流水线失败并打印资源地址与规则 ID"]
    CHK -->|"仅命中告警级"| C_WARN["记录报告并放行至审批单可见"]
    CHK -->|"全部通过"| PASS["进入对应分层审批"]

    classDef in1 fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef gate fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef bad fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef ok fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class IN in1
    class WIN,DEST,CHK gate
    class W_DENY,D_STOP,C_DENY bad
    class C_WARN,PASS ok
```

图 2 五类基础设施策略门禁的优先级判定流程

如上图所示，如果把合规检查和窗口判断放在最前面而把销毁放在最后，就可能出现「一次删库操作只报了缺个标签，却掩盖了真正致命的破坏动作」的荒诞局面；先判窗口与不可逆销毁，才能确保审批人的第一眼永远落在最大风险上。

下面是一段遵循 Rego 1.0 语法（使用 `contains` 与 `if`）的最小可用 OPA 策略示例，一条拦截数据库销毁，一条拦截安全组对全网放行 `22` 端口：

```rego
package main

import rego.v1

deny contains msg if {
    rc := input.resource_changes[_]
    "delete" in rc.change.actions
    rc.type == "aws_db_instance"
    msg := sprintf("拒绝销毁数据库实例：%s（请先评估快照与高危审批）", [rc.address])
}

deny contains msg if {
    rc := input.resource_changes[_]
    rc.type == "aws_security_group"
    ingress := rc.change.after.ingress[_]
    "0.0.0.0/0" in ingress.cidr_blocks
    ingress.from_port <= 22
    ingress.to_port >= 22
    msg := sprintf("禁止安全组对全网开放 SSH 端口：%s", [rc.address])
}
# 配套的 Rego 单元测试夹具（_test.rego），覆盖拒绝、放行与边界三种场景
test_deny_db_delete if {
    msgs := deny with input as {"resource_changes": [{
        "address": "aws_db_instance.orders",
        "type": "aws_db_instance",
        "change": {"actions": ["delete"]},
    }]}
    count(msgs) == 1
}

test_allow_db_update if {
    msgs := deny with input as {"resource_changes": [{
        "address": "aws_db_instance.orders",
        "type": "aws_db_instance",
        "change": {"actions": ["update"]},
    }]}
    count(msgs) == 0
}
```

写完策略和配套测试夹具后，你可以直接在本地或 CI 里用 `opa eval`、`conftest` 与 `opa test` 执行检验：

```bash
# 方式一：用 OPA 直接求值 deny 集合
$ opa eval --data policy/ --input plan.json "data.main.deny"

# 方式二：用 Conftest 执行策略并返回适合 CI 的非零退出码
$ conftest test plan.json --policy policy/

# 运行策略自身单元测试（防止关键字或字段名写错导致静默放行）
$ opa test policy/ -v
```

千万要牢记策略代码和业务代码之间最恐怖的差异：**业务代码写错会抛异常报警，策略规则写错返回的却是一个空结果集，而在门禁语义里「空结果集」就精确等于「全部放行」。**

此外，一条健康的策略仓库应当把结果明确拆成拒绝级（`deny`）与告警级（`warn`）两档：拒绝级只守住不可逆动作与硬合规，直接返回非零退出码阻塞合并；告警级用来提示诸如「新增一台高配机型但尚未超过预算红线」「非生产环境缺少次要监控标签」这类值得记录但不必阻塞交付的风险，结果自动贴到审批单评论里供人工权衡并保留最近 `30` 天。对于存量历史资源无法一次性整改到位的场景，绝不能直接删掉或注释掉规则，而是把豁免对象写进独立的 `exceptions.json` 并强制携带 `expires_at` 到期日期（最长不超过一个季度）和审批人姓名——一旦到期，`opa test` 或门禁自动重新报警，避免临时妥协悄悄演变成永久免检。

顺带展示一段 `exceptions.json` 搭配 `warn` 规则时的真实组织逻辑：你可以在策略里先读取该资源的 `address` 是否出现在未过期的豁免列表里，若命中则从 `deny` 降级为 `warn` 并输出剩余豁免天数，一旦系统时钟越过 `expires_at` 日期就自动重新升回 `deny`。这样一来，合规债务不再是一份埋在 Confluence 文档里没人翻阅的口头清单，而变成了每天在 CI 日志里主动倒计时的工程契约。

另外在成本约束上也要保持清醒：利用 Infracost 或自建单价表可以在 `plan.json` 阶段提前算出「这次提交大概会让每月账单增加多少美元」，但它对按流量、按调用次数计费的弹性云服务很难做到精确预测，而且跨区域单价表维护极易过期；因此成本规则更适合做数量级护栏——例如新增月成本低于阈值直接放行，超过中档阈值触发财务或架构师知会审批，只有超过极高档（如误选百台顶配 GPU 机型）才触发硬性拒绝。

上线策略门禁必须绕开三个高频反模式。第一个是规则太宽——写满十几条命名规范和标签格式检查，却没有一条拦截销毁与全网放行，只需问一句「过去一年的线上事故里哪一次会被这套规则拦住」，答不上来就是太宽。第二个是规则太严——把所有环境全标成高危双审，逼得工程师用 `-target` 绕过计划或直接去控制台手工修改，反而彻底丢掉审计证据。第三个是规则没有测试与定期故意违规演练——一旦某个云资源字段改名，规则既不报错也不命中，流水线每天一片翠绿地静默放行，因此每个季度都应故意提交一次违规测试 PR，亲眼确认门禁确实能亮红灯拦截。

## 从 CI 流水线到集群准入：OPA Gatekeeper、Kyverno 与原生 CEL 策略如何衔接

不过，如果你以为把 `conftest test` 和 `opa eval` 塞进 CI 流水线就万事大吉了，那很快就会在真实的 Kubernetes 生产集群里撞上一道巨大缺口。

为什么呢？因为 CI 流水线门禁守住的只是「经由 Git 仓库提交的变更」，它对以下三类真实写入完全看不见：第一，运维紧急排障时绕开 Git 直接执行的 `kubectl apply` 或 `kubectl edit`；第二，集群里运行着的 Mutating Webhook 或业务 Operator 在运行期动态派生出来的 Pod 和 CRD；第三，Helm Chart 里某个只有在目标集群环境里才被激活的条件分支。

反过来，如果只依赖 Kubernetes 集群内部的准入控制器（Admission Controller），它又管不住 Terraform 创建的云上 VPC、RDS 与 KMS，也没法在 PR 合并之前给出低成本的左移反馈和月度费用估算。

**所以真正稳固的云原生合规防线，必须把「CI 流水线左移门禁」与「集群 API Server 准入终审」串成同一套同源策略体系。**

在讨论三种实现路径之前，也可以顺带看清工具内置策略（例如平台自带的 Sentinel）、通用策略引擎（OPA 一类）和 CI 临时脚本的演进关系：多数团队起步时在 CI 里写几行 Python 或 jq 脚本读 `plan.json` 最快；等到规则超过 `20` 条或者被多个仓库复用时，就应该迁往 OPA、Gatekeeper、Kyverno 或原生 CEL 这类具备标准测试能力的声明式引擎。

在 Kubernetes 准入防线这一侧（整体请求管线位置参见 [[云原生/Kubernetes核心原理与架构/06 API Server 安全与准入防线——认证、RBAC 授权、Webhook 与 CEL 策略|API Server 安全与准入防线]]），今天我们手里一共有三套主流引擎，外加 CI 侧的 OPA/Conftest——我把它们的核心机制、性能开销与适用边界整理在了下面这张对照表里：

| 策略引擎 | 策略语言与载体 | 执行位置与延迟量级 | 离线 CI 左移能力 | 独特能力与主要代价 |
| :--- | :--- | :--- | :--- | :--- |
| OPA / Conftest | Rego（纯文件） | CI 流水线内（毫秒级本地进程） | 原生主打 CI 预检 | 通吃 `plan.json`、YAML、Dockerfile；无法拦集群直连写入 |
| OPA Gatekeeper | Rego（`ConstraintTemplate` + `Constraint`） | 外部 Webhook Pod（数 ms 至数十 ms） | `gator test` / `gator verify` | 与 CI Rego 生态同源、支持跨对象数据同步与后台审计；多一层网络跳点与 Webhook 故障风险 |
| Kyverno | 纯 YAML（`ClusterPolicy`） | 外部 Webhook Pod（数 ms 至数十 ms） | `kyverno test` / `kyverno apply` | 零 Rego 学习门槛，通吃 validate、mutate、generate、verifyImages；复杂跨逻辑表达较冗长 |
| K8s 原生 CEL | CEL（`ValidatingAdmissionPolicy`） | `kube-apiserver` 进程内（微秒至亚毫秒级） | 社区 CEL 测试器 / `kubectl` | 无外部 Webhook 单点与网络超时、K8s v1.30 GA；无跨任意对象全量图查询，侧重单请求快校验 |

从这张表里不难看出三代集群策略引擎的演进脉络：早期的 Gatekeeper 与 Kyverno 都是以集群外置 Webhook Pod 的形态挂载在 API Server 准入链上的，每一次 Pod 或 Deployment 创建都要多走一趟 HTTPS 网络往返和 JSON 序列化，还要维护 Webhook 证书轮换和 `timeoutSeconds`。线上曾经反复出现过这样一种堪称灾难的自举死锁：管理员把 Gatekeeper 或 Kyverno 拦截 `Pod` 创建的规则配成了 `failurePolicy: Fail`，却忘了在 `namespaceSelector` 里排除 `kube-system`、CNI 插件命名空间和策略控制器自己所在的命名空间；某天节点驱逐导致 Webhook Pod 自己重启，控制器调度新建 Pod 时请求打到 API Server，API Server 却偏偏要先回调那个已经挂掉的 Webhook 去询问「这个新 Webhook Pod 能不能创建」——请求超时被拒，控制器原地陷入死锁，整座集群的新 Pod 调度与节点恢复瞬间全部停摆。相反，若为了防死锁改成 `failurePolicy: Ignore`，又意味着攻击者只要打挂 Webhook 就能绕开全部安全门禁。

为了在核心高频校验上彻底甩掉这个外置单点，Kubernetes 在 v1.30 将基于 CEL（Common Expression Language，通用表达式语言）的 `ValidatingAdmissionPolicy` 正式推进到了 GA 稳定版，把策略求值直接搬进了 `kube-apiserver` 进程内部：它非图灵完备、编译期做强类型检查、自带执行开销预算控制（避免一条恶意正则拖垮 API Server CPU），绝不会出现死循环，也不再受外部网络抖动、Pod 重启和证书过期影响。

不过在实战选型时也要看清 CEL 与 Kyverno、Gatekeeper 之间的能力边界：如果你要校验的是供应链镜像签名（比如集成 Cosign 验签容器镜像是否来自受信任的 CI 构建）、在 Pod 创建瞬间自动注入默认的资源配额或 `SecurityContext` 字段，或者在新建业务命名空间时自动派生一套默认拒绝的 `NetworkPolicy` 对象，这类 `verifyImages`、`mutate` 和 `generate` 能力目前依然是 Kyverno 的拿手强项；而如果你的企业已经积累了上百条 Rego 规则并需要同时约束 Terraform `plan.json` 与集群对象，或者需要像 Gatekeeper 那样同步集群内既有 `Ingress` 对象来做跨对象域名冲突检查，那么保留 Gatekeeper 与原生 CEL 分层共存才是更务实的选择。

一个经受过大规模集群检验的分层落地模板是这样的：第一层「热路径硬红线」全部下沉为 Kubernetes 原生 CEL `ValidatingAdmissionPolicy`（例如禁止 `:latest`、禁止 `privileged: true` 特权容器、禁止挂载敏感 `hostPath`、强制配置资源 `requests` 与非 root 运行用户），因为这些规则只看单个请求对象本身、执行频率极高，放在 `kube-apiserver` 进程内既快又绝对不会拖死集群自举；第二层「供应链与自动化派生」交给 Kyverno（做镜像 Cosign 验签、为新命名空间自动生成默认 `NetworkPolicy` 与 `LimitRange`，并在 CI 阶段用 `kyverno apply` 预演同一批 YAML）；第三层「云侧与跨生态统一治理」交给 OPA/Conftest（检查 Terraform `plan.json`、Dockerfile 与 Helm values），若团队专精 Rego 则顺势用 Gatekeeper + `gator test` 统一跨资源审计。

同时请特别盯紧策略本身的发布方式：把策略仓库自身当作一级生产组件来运维，通过 GitOps 以独立的高优先级同步单元下发，新规则一律遵循「CI 告警 + 集群 `Audit`（观察 `1` 至 `2` 周）→ 集群 `Warn`（通知业务团队自查整改）→ 集群 `Deny`（真正拦截）」三步走，并始终为平台 SRE 保留一套严格记录审计日志、可限时解除特定规则绑定的应急机制——避免某条写错正则的策略在深夜故障恢复期反向拦住止血变更。

我们直接对照三份真实可用的集群策略 YAML，体会一下它们各自是怎样把「禁止使用 `:latest` 镜像标签」这一条简单红线落地的。

先看 OPA Gatekeeper（需要拆成定义逻辑的 `ConstraintTemplate` 和绑定范围的 `Constraint` 两份对象）：

```yaml
apiVersion: templates.gatekeeper.sh/v1
kind: ConstraintTemplate
metadata:
  name: k8sdisallowlatesttag
spec:
  crd:
    spec:
      names:
        kind: K8sDisallowLatestTag
  targets:
    - target: admission.k8s.gatekeeper.sh
      rego: |
        package k8sdisallowlatesttag
        violation[{"msg": msg}] {
          c := input.review.object.spec.containers[_]
          endswith(c.image, ":latest")
          msg := sprintf("容器 %s 不得使用 latest 镜像标签：%s", [c.name, c.image])
        }
---
apiVersion: constraints.gatekeeper.sh/v1beta1
kind: K8sDisallowLatestTag
metadata:
  name: prod-no-latest-tag
spec:
  enforcementAction: deny
  match:
    kinds:
      - apiGroups: [""]
        kinds: ["Pod"]
    namespaces: ["orders", "billing"]
```

你可以看到 Gatekeeper 的最大优势是 Rego 逻辑高度可复用（而且能用 `gator test` 直接把这同一份 `ConstraintTemplate` 和渲染后的清单放进 CI 预跑），`enforcementAction` 还能先设成 `dryrun` 或 `warn` 灰度观察存量合规率，再切到 `deny`。

再看 Kyverno，它把所有规则直接写成对 Kubernetes 开发者零门槛的纯 YAML 声明：

```yaml
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata:
  name: disallow-latest-tag
spec:
  validationFailureAction: Enforce
  background: true
  rules:
    - name: check-image-tag
      match:
        any:
          - resources:
              kinds: ["Pod"]
              namespaces: ["orders", "billing"]
      validate:
        message: "生产容器禁止使用 :latest 或省略标签的镜像"
        pattern:
          spec:
            containers:
              - image: "*:?*"
                =(image): "!*:latest"
```

注意 Kyverno 这份 YAML 里的 `background: true` 字段，它不仅能在写入瞬间拦截新 Pod，还会周期性扫描集群里的存量老对象生成 `PolicyReport`；此外 Kyverno 还能直接做镜像签名校验（`verifyImages`）、自动给新命名空间生成默认 `NetworkPolicy`（`generate`），以及在 CI 阶段直接调用 `kyverno apply` 对 GitOps 的 Rendered Manifests 进行无集群预演。

最后看 Kubernetes 原生 CEL `ValidatingAdmissionPolicy` 与对应的 `ValidatingAdmissionPolicyBinding`（API 组 `admissionregistration.k8s.io/v1`，v1.30 GA）：

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata:
  name: disallow-latest-tag.platform.example.com
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
      - apiGroups: ["apps"]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        resources: ["deployments", "statefulsets"]
  validations:
    - expression: >
        object.spec.template.spec.containers.all(c,
          c.image.contains(':') && !c.image.endsWith(':latest'))
      messageExpression: >
        "禁止在 Deployment/StatefulSet 中使用 :latest 或无标签镜像"
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata:
  name: bind-disallow-latest-tag-prod
spec:
  policyName: disallow-latest-tag.platform.example.com
  validationActions: [Deny]
  matchResources:
    namespaceSelector:
      matchLabels:
        env: prod
```

在这段原生策略里，`failurePolicy: Fail` 之所以终于敢放心打开，是因为它的求值就发生在 API Server 进程内存里，根本不存在外置 Webhook Pod 崩溃导致的集群自举死锁；而且它还支持 `paramKind` / `paramRef` 把可调阈值外置到 ConfigMap 或自定义参数对象里、用 `variables` 缓存复用复杂子表达式、用 `auditAnnotations` 往 Kubernetes 审计日志里直接写下合规判定结论。把 `validationActions` 改成 `[Audit, Warn]` 就能实现和 Gatekeeper `dryrun` 同样的渐进上线效果。

至于从 CI 左移到集群终审之间那段最容易失控的衔接缝隙，还要警惕「策略版本错位」：如果策略仓库刚合并了一条新规则，集群里的 Gatekeeper 或 `ValidatingAdmissionPolicy` 已经更新到 `v2.1`，但业务仓库的 CI 流水线镜像里还缓存着上个月的 `v1.9` 规则包，开发者就会天天遇到「本地和 CI 全绿，合并后 Argo CD 同步却红灯报错」。**在双道防线里，保持 CI 与集群消费同一不可变版本的策略包，和把策略逻辑写对同样重要。**解决方式很简单——让 CI 检查作业直接拉取带不可变版本号标签或 digest 的策略 OCI 制品（或者统一引用同一策略主分支的固定 tag），并由监控面板定期比对「CI 策略版本」与「集群生效策略版本」是否一致。

还有一个在真实排障时非常救命的细节：对于 `ValidatingAdmissionPolicy` 而言，虽然 `kube-apiserver` 进程内求值不会因 Webhook 崩溃导致自举死锁，但在编写 `matchConstraints` 时仍建议对 `kube-system`、节点关键守护进程以及策略控制器自身所在的命名空间保持克制，同时充分利用 `matchConditions`（例如仅对带指定标签或非平台管理员用户的请求生效）来进一步缩减不必要的求值范围与升级时的误伤面。

另外需要补回一条至关重要的版本边界：如果你确实需要像 Kyverno 那样在 API Server 进程内直接改写请求字段（而不仅仅是做拒绝校验），Kubernetes 社区已经沿着 CEL 路线推出了 `MutatingAdmissionPolicy`，但它在各小版本中的成熟度状态（Alpha/Beta/GA）仍在快速演进，落地前务必核对目标集群版本、API 组启用情况与特性开关。

为了让「CI 预检」和「集群准入」真正共用同一份规则源文件，你可以在流水线里直接调用 Gatekeeper 和 Kyverno 各自的离线 CLI，对预渲染好的 Kubernetes 清单提前跑一遍校验：

```bash
# 使用 Gatekeeper 离线工具 gator 直接拿集群 ConstraintTemplate 预检清单目录
$ gator test --filename=rendered-manifests/ --filename=policies/gatekeeper/

# 使用 Kyverno CLI 在无集群环境下对 rendered manifests 执行相同 ClusterPolicy
$ kyverno apply policies/kyverno/ --resource rendered-manifests/ --policy-report
```

你可以看到，这两条命令在 CI 阶段消费的正是集群里即将部署的那同一批策略 CRD 文件，不需要再把 Rego 或 YAML 规则人工抄写第二遍，也就从根源上杜绝了「PR 里全绿、同步进集群却被准入拒绝」的分裂现场。

接下来，我用一张双道防线架构图把「Terraform 云资源」「GitOps 预渲染应用清单」和「集群 API Server 进程内 CEL / 外置 Webhook」串在一起：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph CI["第一道防线：CI 流水线左移（快反馈）"]
        TF["Terraform plan.json"] --> OPA["OPA / Conftest<br/>拦删库、成本、网段"]
        RM["Rendered Manifests<br/>K8s YAML"] --> LEFT["gator / kyverno apply / CEL 测试器<br/>合并前预检"]
    end
    subgraph K8S["第二道防线：集群 API Server 终审（防绕过）"]
        REQ["GitOps 同步 / 人工 kubectl<br/>Operator 派生对象"] --> API["kube-apiserver"]
        API --> CEL["原生 ValidatingAdmissionPolicy<br/>进程内 CEL（微秒级无单点）"]
        CEL --> WH["Gatekeeper / Kyverno Webhook<br/>复杂规则、mutate 与验签"]
        WH --> ETCD[("etcd 持久化")]
    end
    REPO[("单一策略规则仓库<br/>Audit → Warn → Deny 同步发布")] -.->|"同源版本分发"| OPA
    REPO -.->|"同源版本分发"| LEFT
    REPO -.->|"GitOps 下发"| CEL
    REPO -.->|"GitOps 下发"| WH

    classDef ci fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef k8s fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    classDef repo fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    class TF,OPA,RM,LEFT ci
    class REQ,API,CEL,WH,ETCD k8s
    class REPO repo
```

图 3 串联 CI 预审与集群原生 CEL、Webhook 终审的同源双道策略防线

从上图中不难看出衔接最关键的工程纪律：**CI 门禁与集群准入绝不能各自维护两本互不相干的规则手册。**

两套规则一旦分叉，开发者就会遭遇最沮丧的体验——PR 在 CI 里全绿合并了，结果 Argo CD 同步进集群时被 API Server 准入无情拒绝，应用长期卡在 `OutOfSync`（详见 [[云原生/平台工程与IaC/04 GitOps 与应用交付——Helm、Kustomize、ArgoCD 与漂移检测|GitOps 与应用交付]]）。

所以落地时的标准姿势是「同源单仓、分层分工」：把所有策略收束进同一个策略仓库统一测试和打版本标签；单请求、无状态、高频的热路径校验优先下沉给进程内原生 CEL `ValidatingAdmissionPolicy`；涉及镜像签名验证、默认资源注入与自动生成配套对象时交给 Kyverno，而与 CI `plan.json` 共享 Rego 资产的组织继续复用 Gatekeeper；所有新策略一律先以 `Audit` / `Warn` 影子模式运行一到两周清零误报，再切换至 `Deny`，并严格豁免 `kube-system`、CNI 插件与核心平台控制器命名空间，避免自己锁死自己。

## 分层审批、四层凭据隔离与多环境晋升

机器能判定的全部交给上面两道策略防线之后，我们终于可以把人类审批人最稀缺的注意力，集中到真正需要判断的少数高危变更上。

为什么很多审批流形同虚设？因为审批单上永远只有一句空洞的「是否同意本次变更」，审批人既没时间翻几百行输出，也不知道该核对什么。

一份有效的审批单必须拆成三个对照计划就能客观回答的问题：这是什么变更（资源、动作、环境、数量）？会影响谁（上游服务、下游依赖与时间窗口）？出事了怎么回滚（具体手段与预计耗时）？

对比一下坏审批单与好审批单的差别：「调整网络配置」是一句无法验证的废话，而「在 `prod-cn` 变更 `aws_security_group.api` 新增内网段 `10.30.0.0/16` 入站 `443` 端口，影响 `api-gateway`，回滚方式为 revert 提交重跑流水线预计 `15` 分钟」则让评审人一眼就能核对事实；只要第三问的答案填着「无」或者空白，审批人唯一正确的动作就是直接打回，或者强制升级到最高架构评审层级。

在分层机制上，判据必须可被机械读取（最好直接由第三段门禁输出分级标签），而不是写死在无人翻阅的 PDF 制度里：

- 低危自助（非生产环境，或仅新增可再生资源且无删除/替换）：门禁全绿即自动执行，完整留痕即可，目标耗时分钟级。
- 中危单人（生产环境新增或原地修改，影响数量在阈值内）：一名服务或平台负责人复核，目标 `1` 个工作日内。
- 高危双人（触碰 `delete`/替换、VPC 网络、IAM 权限、KMS 密钥、数据库引擎）：两名审批人且至少一位领域专家，必须落在指定变更窗口内，不可随意豁免。
- 紧急止血（线上事故）：允许快速通道执行并强制在 `24` 小时内事后补审，但完整日志与计划证据一条都不能少。

这里必须强调一条底线：审批不能直接豁免门禁里的硬拒绝项——一旦允许领导在审批界面上点一下就越过 `deny` 规则，面对上线压力时门禁会在一个月内名存实亡。

为什么要如此费心设计分层？我们用一组简单的示例算账就能看清审批疲劳的隐性代价：假设团队每周产生 `35` 个基础设施变更，其中 `28` 个低危、`5` 个中危、`2` 个高危；如果全部要求单人审批，每周审 `35` 份、每份扫 `8` 分钟约耗时 `4.7` 人时，看似不多，但当 `80%` 的审批单都是「改个标签」时，审批人早已养成了肌肉惯性，轮到第 `35` 份删生产库的计划时，他大概率还是只看 `8` 分钟就点下同意；反过来，分层后 `28` 个低危自助放行，`5` 个中危各看 `8` 分钟，`2` 个高危能匀出足足 `40` 分钟深入查依赖、核回滚，总工时反而压到了 `2` 人时以内，省下的是时间，救下来的是注意力质量。

讲完人的防线，我们立刻要加固机器手里那把最大的钥匙——凭据与权限的四层隔离。

基础设施流水线能创建账号、改网络、删数据，它的凭据防护等级绝对不能照抄业务流水线。我把这四层独立防线与它们阻断的泄露路径整理在了下面这张对照表里：

| 隔离层级 | 隔离了什么 | 落地机制 | 阻断的核心泄露路径 | 额外维护代价 |
| :--- | :--- | :--- | :--- | :--- |
| 第一层 | CI 与生产集群写权限 | 集群侧走 GitOps Pull 模式，CI 不持 `kubeconfig` | CI 插件或构建脚本被攻破后直改生产 | 维护集群内 GitOps 控制器 |
| 第二层 | 计划身份与执行身份 | `plan` 只读角色、`apply` 可写角色分离 | PR 阶段执行不可信代码时获得生产写权限 | 维护两套 IAM 角色且承受读视野差异 |
| 第三层 | 不同环境之间 | 每环境独立云账号（非仅同账号多角色） | 测试流水线模板写错或凭据泄露波及生产 | 账号增多，配额与账单需多账号治理 |
| 第四层 | 长期密钥与短期凭据 | OIDC 联邦身份动态换取约 1 小时短期令牌 | 长期 AK/SK 泄露进 CI 变量或日志后永久有效 | 需严格配置信任策略，排障多一跳 |

四层防线必须叠在一起成立：单开第一层，CI 依然可能拿着只读凭据泄密；单开第四层，一枚有效期 `1` 小时的短期凭据依然足够删光同一个生产账号。

我们来看一段典型的 GitHub Actions 通过 OIDC 联邦身份换取 AWS 短期凭据的工作流片段：

```yaml
permissions:
  id-token: write
  contents: read

jobs:
  apply:
    environment: production
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: arn:aws:iam::123456789012:role/infra-prod-apply
          aws-region: ap-northeast-1
      - name: Execute bound plan
        run: terraform apply -input=false tfplan
```

读懂这段 YAML 时一定要把目光盯向云侧的 IAM Trust Policy（信任策略）：**真正的安全边界并不在这几行工作流里，而在云侧信任策略有没有把 `sub` 声明死死限定在指定仓库、指定主分支与指定生产环境。**如果信任策略宽泛到只校验云账号 ID，任何仓库的工作流都能申请换取这枚生产执行角色，联邦身份反而比静态密钥更危险。

下面这段精简后的 AWS IAM 信任策略 JSON，演示了正确收敛 `sub` 声明的最小写法：

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Federated": "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com" },
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {
      "StringEquals": {
        "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
        "token.actions.githubusercontent.com:sub": "repo:org/infra-repo:environment:production"
      }
    }
  }]
}
```

可以看到，只要 `token.actions.githubusercontent.com:sub` 精确锁定了组织、仓库名与受保护环境名，即便同组织下其他仓库或未经审批的 PR 分支试图申请令牌，云侧 STS 服务也会在签发阶段直接拒绝。

同时别忘了逐条堵住另外六条极容易被忽视的凭据泄露路径：第一是调试日志意外回显明文变量（打开 `TF_LOG=DEBUG` 后敏感头信息直接打进 CI 日志，需靠第四层配合日志脱敏）；第二是工作目录或 `.terraform` 插件缓存跨作业复用残留敏感文件（靠第一层与第三层隔离）；第三是在拥有机密上下文的目标仓库触发事件里检出外部 PR 分支不可信代码（尤其要警惕 GitHub Actions 的 `pull_request_target` 搭配检出 `head.sha`，攻击者只需往测试脚本里加一行读取环境变量并外发的命令就能瞬间偷走凭据，必须靠第二层与第四层严格隔离）；第四是把含明文的 `tfplan` 当成普通构建产物公开归档；第五是复制流水线模板忘了修改目标环境参数导致测试环境误连生产；第六是信任策略过宽允许任意分支假定生产执行角色。

还有一个极其阴险的配置漏洞值得专门拎出来强调：判断当前执行环境究竟是 `dev` 还是 `prod` 的环境标识，必须由受保护的流水线平台上下文直接注入（例如 CI 侧受保护分支与 Environment 约束），绝不能从仓库里的 HCL 变量文件或 YAML 标签读取——否则任何恶意提交只要悄悄改一行 `env = "dev"`，就能把原本需要双人高危审批的生产变更降级成「非生产自动放行」。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TB
    PR["PR / 合并请求"] --> PLAN_JOB["计划作业（只读 Role · OIDC 短期令牌）"]
    PLAN_JOB --> ART[("加密计划产物库<br/>tfplan + plan.json（限期访问）")]
    ART --> GATE["OPA 门禁 + 分层审批<br/>（绑定计划 SHA 哈希）"]
    GATE --> APPLY_JOB["执行作业（可写 Role · 仅 prod 环境可假定）"]
    ART --> APPLY_JOB
    APPLY_JOB --> CLOUD["独立生产云账号资源"]
    GIT[("受保护 Git 主干")] --> CTRL["集群内 GitOps 控制器<br/>（Pull 模式，凭据不出集群）"]
    CTRL --> K8S["生产 Kubernetes 集群"]

    classDef ro fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef rw fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef sec fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef dst fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class PR,PLAN_JOB,GIT ro
    class APPLY_JOB,CTRL rw
    class ART,GATE sec
    class CLOUD,K8S dst
```

图 4 涵盖 CI 分权、OIDC 短期令牌与集群 Pull 模式的四层凭据隔离架构

如上图所示，整条交付链上没有任何一个环节长期保管静态生产密码，而且计划身份、执行身份与环境账号各自物理隔离。

最后看一眼多环境晋升原则：晋升的永远是经过审查的代码，绝不是某一个环境生成的 `plan` 产物。

常见的多环境组织方式有三种：同一份代码用工作区或不同 `tfvars` 区分（代码只有一份一致性最高，但权限弱隔离容易跑错参数）、按目录分离让每个环境持有独立配置与状态（差异显式且可按目录挂载不同凭据与审批，代价是要防模块版本飘移），以及应当坚决反对的「分支即环境」（分支落后主干后 PR diff 与真实状态差异完全脱节，且容易冲突与遗漏回滚）。每跨过一个环境（`dev` → `staging` → `prod`），都必须使用目标环境自己独立的状态文件、独立凭据、独立配置变量重新跑一遍 `plan`、策略门禁和审批——因为状态基线、只读视野和已有存量资源在三个环境里完全不同。

还有一个极其阴险的小漏洞：判断当前是 `dev` 还是 `prod` 的环境标识，**必须由受保护的流水线上下文注入**，绝不能从 HCL 变量文件里读取，否则恶意提交只需改一行 `env = "dev"` 就能把原本属于生产的高危变更降级成「非生产自动放行」。

## 六类变更证据、三层回滚与五级平台工程路线图

基础设施变更一旦出了事故，现场状态往往已经面目全非、被删的对象可能早已消失，此时能帮助你准确复盘「到底是谁在什么依据下改坏的」的唯一可靠资产，就是流水线归档下来的六类证据，而且每一类一旦缺失都会在复盘会上留下无法填补的盲区：计划产物与 SHA256 哈希缺失，就永远无法证明线上实际执行的正是审批单里那一份；策略门禁结论与策略仓库 commit 版本缺失，复盘就分不清究竟是「当时没写这条规则」还是「规则写错静默放行了」；审批记录（建议合规保留一年以上）缺失，责任边界无从界定；完整执行输出、退出码与调用身份缺失，就分辨不出哪些资源成功创建而哪些失败残留；变更前后的状态文件版本号快照缺失，就无法准确还原改坏之前的旧属性形态（虽然多数远端后端支持对象版本历史且记录版本号几乎零成本，但快照本身含敏感明文必须加密受控）；最后是触发来源与关联 PR/变更单缺失，让人根本还原不出当年为什么要冒这个险发起变更。

有了证据，再来看出事后的**三层回滚**：

- 第一层是回退 Git 提交并重跑完整流水线（通常耗费 `15` 至 `60` 分钟，耗时大头往往在审批而非执行；适合对象可重建且无数据丢失的场景，建议为「回退到上一已审批快照」开辟绿色通道）。
- 第二层是基于备份或卷快照恢复（耗时 `1` 至 `6` 小时，恢复丢多少数据完全取决于你的 RPO 与事前是否真做过备份验证）。
- 第三层是人工应急修复（耗时数小时至数天，风险最高；一旦动用第三层，事后必须立刻把改动回填进代码并跑一次空 `plan` 确认零漂移）。

不过，对于删库、删存储桶、销毁密钥、清空 DNS 区域这类真正不可回滚的变更，没有任何一层回滚能救命，你只能把防线彻底前移到执行之前：在配置层加 `prevent_destroy` 且在云控制台侧同时开启删除保护开关（两层缺一不可，因为 HCL 防护挡不住手工控制台删除），给 KMS 密钥强制配置延迟销毁等待期，并让审批单的「回滚手段」字段成为硬性卡点。

站在整套「平台工程与 IaC」专栏的终点，我想用一张五级平台工程演进路线图，把我们在 [[云原生/平台工程与IaC/01 IaC 的三代——脚本、声明式与控制器|IaC 的三代]] 一路走到今天的全部内容收束在一起：

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    L1["L1 手工控制台<br/>痛点：无记录不可复现"] -->|"出现第二次不知谁建的"| L2["L2 版本化脚本<br/>痛点：不幂等难回滚"]
    L2 -->|"脚本改到第三版需回滚"| L3["L3 声明式供应<br/>Terraform 状态与计划"]
    L3 -->|"两轮 plan 之间漂移失控"| L4["L4 持续收敛<br/>Crossplane + GitOps"]
    L4 -->|"使用方多到审不过来"| L5["L5 平台 API 自助<br/>抽象、策略门禁与配额"]

    classDef l1 fill:#44475a,stroke:#ff5555,color:#f8f8f2
    classDef l2 fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef l3 fill:#44475a,stroke:#f1fa8c,color:#f8f8f2
    classDef l4 fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef l5 fill:#44475a,stroke:#50fa7b,color:#f8f8f2
    class L1 l1
    class L2 l2
    class L3 l3
    class L4 l4
    class L5 l5
```

图 5 以真实痛感驱动升级的五级平台工程演进路线图

从上图中不难看出，每一级升级都不是为了追赶时髦工具，而是因为当前级别的固有失效模式已经开始造成真金白银的事故损失——从手工的无记录（第二次问起「这资源是谁建的」就该升级），到脚本的不幂等（同一脚本改到第三版或需要回滚就该升级），再到声明式的状态漂移（两轮 `plan` 之间被手工改坏就开始需要持续收敛），直到 L5 平台工程 API 面临使用方规模远超平台人力时的抽象泄漏风险。

如果把今天这整篇内容压成三个最好记的数字骨架，那就是：五段执行结构（静态检查、计划、门禁、审批、执行，用同一份 `tfplan` 死死绑定）、五类策略门禁（不可逆销毁优先，并把 OPA/Conftest CI 左移与 Gatekeeper、Kyverno、原生 CEL 准入终审同源衔接），以及四层凭据隔离（CI 无写权、计划执行分权、环境物理隔离、OIDC 短期令牌）。

> [!note] 备注：门禁密度的定价原则
> 基础设施门禁的密度应当与失败单位、验证难度和恢复耗时成正比，而不是与团队流程复杂度成正比。给每一个低危标签改动都加上双人审批的组织，和完全不设门禁的组织，其实犯的是同一个错误——它们都没有把最稀缺的评审注意力放到真正不可逆的风险上。

如果把前面关于版本演进、策略门禁和凭据隔离的所有判断浓缩在一起，你还可以用一句非常朴素的判断检验自己团队当下的 CI/CD for Infra 是否真的建对了：设想明天有一位刚入职的新人误删了一段生产数据库配置并提交了 PR，系统能不能在不依赖某个资深专家恰好在线盯屏的情况下，在 `2` 分钟内明确标出「这是一次破坏性销毁」、在执行端物理隔离掉他触碰生产密钥的可能，并且哪怕事后通过紧急通道绕行也能留下完整不可篡改的六类证据？如果答案是肯定的，你的防线就已经真正成型了。

## 总结

在今天这篇文章中，我为你详细讲解了基础设施 CI/CD 流水线为什么不能照抄业务应用流水线，从不可逆性、爆炸半径、验证难度、低频操作和审批人稀缺五处不对称出发，拆解了绑定同一份 `tfplan` 产物的五段执行结构、`-target` 破坏依赖图边界、部分失败续做机制与四种断裂形态。

随后，我们一起看清了策略门禁必须读取 `plan.json` 而不是 HCL 源码的五层转换原因，剖析了 `actions` 破坏性替换、到期豁免契约与 Rego 单元测试夹具，再用 OPA Gatekeeper、Kyverno 和 Kubernetes v1.30+ 原生进程内 CEL `ValidatingAdmissionPolicy` 搭建了「CI 左移预审 + API Server 终审」的双道同源防线，并补齐了 Webhook 自举死锁防范、版本一致性管控、分层审批与疲劳算账、四层凭据隔离、OIDC 联邦信任策略、多环境晋升边界、六类证据与三层回滚机制。

至此，整个「平台工程与 IaC」专栏的六篇核心内容就已经全部串成了一个完整体系：从 [[云原生/平台工程与IaC/01 IaC 的三代——脚本、声明式与控制器|IaC 三代演进]] 建立知识坐标，用 Terraform 与 Crossplane 分别驾驭存量供应与持续协调，用 Helm、Kustomize 与 GitOps 管住应用交付和状态漂移，用蓝绿、Canary 与 Feature Flag 拆解发布风险，最后用今天的策略门禁与凭据隔离把整个生产环境的变更边界牢牢锁住。如果你想进一步深入集群底层如何执行这些准入策略、或者亲手编写驱动云资源的控制器，可以继续衔接阅读 [[云原生/Operator与控制面扩展/00 专栏导览|Operator 与控制面扩展专栏]] 以及 [[云原生/Kubernetes核心原理与架构/06 API Server 安全与准入防线——认证、RBAC 授权、Webhook 与 CEL 策略|API Server 安全与准入防线]]。

## 参考资料

1. HashiCorp Terraform Documentation, *plan, apply & JSON Output Format*: https://developer.hashicorp.com/terraform/internals/json-format
2. Open Policy Agent Documentation, *Rego Language Reference*: https://www.openpolicyagent.org/docs/latest/
3. Conftest Official Documentation: https://www.conftest.dev/
4. OPA Gatekeeper Official Documentation, *ConstraintTemplates & Gator CLI*: https://open-policy-agent.github.io/gatekeeper/website/docs/
5. Kyverno Official Documentation, *ClusterPolicy, Validate & Kyverno CLI*: https://kyverno.io/docs/
6. Kubernetes Official Documentation, *ValidatingAdmissionPolicy (CEL, GA in v1.30)*: https://kubernetes.io/docs/reference/access-authn-authz/validating-admission-policy/
7. GitHub Actions Documentation, *Security Hardening with OpenID Connect*: https://docs.github.com/en/actions/deployment/security-hardening-your-deployments/about-security-hardening-with-openid-connect
8. Argo CD Official Documentation, *Sync Windows*: https://argo-cd.readthedocs.io/en/stable/user-guide/sync_windows/
