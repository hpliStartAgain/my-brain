---
title: "03 容器镜像与 rootfs——从 chroot、pivot_root 到 OverlayFS 分层机制"
date: 2026-12-16
tags: [云原生, 容器, Linux, 存储引擎]
keywords: [rootfs, chroot, pivot_root, MountNamespace, OverlayFS, Copy-on-Write, Whiteout, OCI Index, DiffID, ChainID, metacopy, eStargz, 多阶段构建, distroless]
aliases: [容器镜像与rootfs, OverlayFS分层机制, UnionFS与容器镜像]
---

# 03 容器镜像与 rootfs——从 chroot、pivot_root 到 OverlayFS 分层机制

**摘要：**

拥有了 Namespace 的进程视图隔离和 Cgroups 的物理资源限制后，容器距离真正独立运转还差最贴身的一块拼图：容器里的业务进程执行 `ls /` 时，看到的为什么不是宿主机根目录，而是只属于自己的系统库、配置文件与运行目录？本文沿着「切根隔离原理 → OCI 镜像寻址链与三类哈希 → OverlayFS 四目录与内核进阶机制 → 节点排障与按需延迟拉取 → 多阶段构建与存储分工边界」这条因果主线，为你彻底拆解容器镜像与 `rootfs` 的底层真相。文章先剖析 `Mount Namespace` 配合 `pivot_root` 如何构造私密根目录并彻底切断宿主机退路，钉死「`rootfs` 只包含用户态目录树而绝不包含内核」的根本铁律；随后逐层解剖多架构 OCI `Image Index`、`Manifest`、`Config` 与分层压缩包，亲手用 `ctr -n k8s.io content get` 与快照器挂载指令推演 `Blob Digest`、`DiffID` 与 `ChainID` 如何完成校验并映射到 `containerd` 本地磁盘快照目录；接着通过 `mount -t overlay` 与 `getfattr` 实操，讲透读路径、整文件 `copy-up`、`whiteout` 与 `trusted.overlay.opaque` 目录遮蔽、`redirect_dir` 零拷贝目录重命名以及 `metacopy=on` 延迟数据复制机制；最后结合 `df -i` 节点 `inode` 耗尽排障、`eStargz` 与 `Nydus` 按需延迟拉取的收益与边界、多阶段构建和 `Volume` 持久化分工，帮助你建立起一套完整的生产级容器文件系统与镜像分发认知。

## 为什么容器需要独立的 rootfs：挂载隔离与根目录的切换

今天我和你分享的主题是：容器镜像与 `rootfs` 的底层原理，以及 Linux 内核如何通过 Mount Namespace、`pivot_root` 与 OverlayFS 联合文件系统构造出独立的容器根目录。

在前面两篇文章里，我们已经一起搭起了容器的头两根支柱：[[云原生/容器运行时与镜像原理/01 容器的本质——从进程边界、Linux Namespace 到 OCI 运行时标准|第一篇文章]] 用 Linux Namespace 给进程戴上了「看不见宿主机其他进程和网卡」的视图障眼法，[[云原生/容器运行时与镜像原理/02 资源约束与压力感知——从 Cgroups v1 到 Cgroups v2 统一层级与 PSI|上一篇文章]] 用 Cgroups v2 和 PSI 给进程套上了限制 CPU、内存与磁盘 I/O 用量的物理边界。

不过，你现在不妨在脑海里做一次推演：假设我们在宿主机上用 `clone()` 传入了 `CLONE_NEWPID | CLONE_NEWNET | CLONE_NEWUTS | CLONE_NEWIPC` 创建出一个新进程，然后在这个进程里敲下一行 `ls /` 或者尝试打开 `/etc/nginx/nginx.conf`，它看到的会是什么？

答案非常扫兴：它看到的依然是宿主机自己的整个根目录。不仅容器里跑 Python 3.12 还是 Python 3.8 完全受制于宿主机上 `/usr/bin/python3` 装了什么版本，而且容器进程只要随手去读 `/etc/shadow` 或 `/root/.ssh/id_rsa`，宿主机上的敏感数据依然一览无余。

所以，一个容器要想真正兑现「一次打包、随处运行」的承诺，就必须彻底改写进程眼里看到的整个文件目录树，而完成这件事情的第一步，就是操作系统里历史最悠久的一个系统调用：`chroot`。

早在 1979 年的 Unix Version 7 中，开发者就引入了 `chroot`（change root）系统调用，最初只是为了给 FTP 服务或编译测试划分一个受限目录。它的用法极其朴素：把当前进程及其后续子进程对 `/` 路径的解析起点，切换到一个指定的子目录（比如 `/var/sandbox`）。

然而，只要把 `chroot` 放进真实的多租户安全模型里推敲，你就会立刻发现它只是一道纸糊的栅栏。

一方面，进程调用 `chroot` 之后，整个操作系统的全局挂载点表（Mount Table）纹丝不动——如果在 `chroot` 内部重新执行挂载操作，宿主机全局文件系统会直接受到波及；另一方面，只要进程在进入 `chroot` 之前或运行过程中还持有一个指向沙箱外部某目录的文件描述符，恶意程序就能利用经典的「双重 `chroot`」手法把当前工作目录一路 `..` 爬出新根之外，轻松完成沙箱逃逸。

正因为 `chroot` 只能改路径解析指针、却无法隔离挂载树本身，Linux 内核在 2002 年（Linux 2.4.19）推出了史上第一个 Namespace——`Mount Namespace`（标志位 `CLONE_NEWNS`），再搭配上真正能够搬移整棵挂载树的 `pivot_root` 系统调用，这才彻底补全了容器切根的安全与功能隔离保障（关于 Linux 虚拟文件系统 VFS、inode 与挂载表的内核详情，你可以结合 [[Linux/文件系统与存储/00 专栏导览|Linux 文件系统]] 一起对照理解）。

为了让你亲眼看清 `Mount Namespace` 与 `pivot_root` 到底比单纯的 `chroot` 多做了什么，我们直接在宿主机上不靠 Docker，用几条原生的 Linux 命令手工完成一次标准的容器「切根」流程：

```bash
# 1. 准备一套极简目录树作为容器的新根目录（这里以 Alpine minirootfs 为例）
$ mkdir -p /tmp/root-lab/rootfs
$ tar xf alpine-minirootfs-3.20.0-x86_64.tar.gz -C /tmp/root-lab/rootfs

# 2. 创建独立的 Mount 和 PID Namespace 并进入（--propagation private 防止挂载事件外泄）
$ unshare --mount --pid --fork --propagation private /bin/bash

# 3. 将新根目录先 bind mount 到自身，使其成为一个独立挂载点（pivot_root 的硬性前置要求）
# mount --bind /tmp/root-lab/rootfs /tmp/root-lab/rootfs
# cd /tmp/root-lab/rootfs
# mkdir -p .old_root

# 4. 用 pivot_root 交换根挂载点：当前目录成为新 /，宿主机旧根挪进 .old_root
# pivot_root . .old_root

# 5. 补挂新 PID Namespace 对应的 /proc，并懒卸载旧根彻底斩断退路
# mount -t proc proc /proc
# umount -l /.old_root && rmdir /.old_root
```

请顺着上面第 3 步到第 5 步的注释把机制走透，这里面每一步都不是多余的仪式感。

首先，为什么第 3 步非要把一个普通目录 `mount --bind` 挂到自己头上？因为内核的 `pivot_root(new_root, put_old)` 系统调用严格要求 `new_root` 和当前 `/` 都必须是一个实实在在的挂载点（Mount Point），而不仅仅是一个普通文件夹。

其次，第 4 步执行 `pivot_root . .old_root` 之后，当前 Mount Namespace 里的根挂载点被原子性地替换成了 Alpine 目录树，宿主机原本庞大的根目录体系被整体收纳进了 `/.old_root` 子目录下面。

紧接着第 5 步通过 `umount -l /.old_root` 把宿主机旧根从当前 Mount Namespace 的挂载树上彻底卸载抹除并删除空目录。**`pivot_root` 替换根挂载点并卸载旧根，彻底斩断了容器的逃逸退路。**

不过，在这套被切换出来的崭新根目录（`rootfs`）里，有一条初学者几乎百分之百会理解错的底层铁律，我必须在这里加粗为你钉死。

**需要明确的是，容器 `rootfs` 只包含用户态文件目录与运行库，绝不包含操作系统内核。**

在上面我们解压出来的 `alpine-minirootfs` 目录里，你可以翻遍里面的 `/bin`、`/etc`、`/lib` 和 `/usr`，看到 `busybox` 工具集、`musl libc` 动态库和 `/etc/apk` 软件包索引，但你绝对找不到 `/boot/vmlinuz` 内核镜像，也找不到任何 `systemd` 硬件枚举或内核模块加载过程。

这正是它和 KVM 虚拟机磁盘镜像（`.qcow2` 或 `.raw`）最根本的分界线：虚拟机镜像里必须带着一套完整的 Linux Kernel、Bootloader 与设备驱动，开机时由 QEMU 加载引导；而容器一旦通过 `pivot_root` 切好 `rootfs` 并执行 `execve()` 之后，业务进程发起的每一条 `open()`、`read()`、`socket()` 系统调用，依然是直接穿透出来交给宿主机同一个 Linux 内核去处理的。`rootfs` 所做的全部事情，就是替这个进程把用户态能摸到的文件、命令和动态链接库备齐，至于内核态的能力，全部统一复用宿主机的底座。

为了让你把 `chroot` 的路径重定向、`Mount Namespace + pivot_root` 的挂载树替换以及两者共用的宿主机内核关系一眼看清，我把它们画在了下面这张对照图里。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph CHROOT["传统 chroot（同一棵宿主机挂载树）"]
        direction TB
        C_P["沙箱进程<br/>（仅根目录指针偏移至 /var/sandbox）"]
        C_MT["全局 Mount Table<br/>（挂载动作污染宿主机，存在描述符逃逸）"]
        C_P --> C_MT
    end

    subgraph PIVOT["Mount Namespace + pivot_root（现代容器）"]
        direction TB
        P_P["容器进程<br/>（只见独立的 Alpine/Ubuntu 用户态 rootfs）"]
        P_MT["私有 Mount Table 副本<br/>（新根替换 /，旧根 umount -l 彻底卸载）"]
        P_P --> P_MT
    end

    C_MT --> KERN["所有进程共享同一份宿主机 Linux 内核<br/>（rootfs 绝不包含 Kernel）"]
    P_MT --> KERN

    classDef ch fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef pv fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef kr fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class C_P,C_MT ch
    class P_P,P_MT pv
    class KERN kr
```

图 1 chroot 与 Mount Namespace 配合 pivot_root 切换容器根目录的隔离结构对比

如上图所示，通过 `Mount Namespace` 隔离出私有挂载表，再用 `pivot_root` 把宿主机旧根彻底卸掉，容器终于拥有了一个安全且自包含的用户态 `rootfs` 世界，完成了挂载隔离的完整机制。

## 什么是容器镜像：从「一叠只读目录树」到 OCI 镜像解剖

搞定了单机如何把一个 `rootfs` 目录切给容器使用之后，接下来的工程难题才真正考验设计者的智慧：一台宿主机上动辄要跑几十上百个容器，每个容器都需要一套完整的 `rootfs`，我们该怎么准备和分发这些目录树呢？

不妨先算一笔最朴素的账。假设你的团队基于 Ubuntu 22.04（基础文件系统约 `78 MB`）装上了 Python 3.11 和业务依赖包（约 `180 MB`），整套 `rootfs` 解压出来大约 `260 MB`。

如果采用最笨的「全量拷贝」做法——每启动一个容器就把这 `260 MB` 目录完整复制一份——那么一台运行 50 个业务实例的宿主机光基础文件就要白白烧掉 `13 GB` 磁盘空间，而且每次拉起新容器前光等 `cp -a` 拷贝数万个小文件就得好几秒钟，容器的弹性启动优势瞬间就会破产；在网络分发侧，哪怕业务代码只改了一行 `app.py`，镜像仓库和节点之间每次也要重新传输几百兆完全重复的操作系统底层文件。

面对这笔算不过来的账，容器先驱们想出了一个极其优雅的破局思路：把公共不变的基础环境抽出来做成只读共享底座，让所有容器共同引用这一份只读目录树，而每个容器运行期自己独有的文件修改，只在一个极小的私有可写层里记录增量变更。

再进一步，即便在构建阶段，我们也没必要把「基础操作系统 + Python 运行时 + 业务代码」揉成一整坨铁板，而是可以把每次环境变化都切分成一个个彼此叠加的只读变更集（Layer）。这样一来，同一团队开发 20 个不同的 Python 微服务时，Ubuntu 基础层和 Python 运行时层在镜像仓库、网络传输和宿主机本地磁盘上都只需要存唯一一份，每个服务只需要各自额外存储几百 KB 的业务代码层即可。

沿着这个思路推到底，我们就可以给容器镜像下一条最准确、毫无玄学色彩的技术定义：**容器镜像的本质，就是多层只读目录树 `rootfs` 再配上一份描述启动参数与哈希校验的 OCI 清单。**

为了让你不只是记住这句话，而是能亲手摸到镜像里面的实体结构，我们直接在终端里用 `docker manifest` 或 `skopeo` 检查一个真实镜像的内部构成，看看一个 OCI 镜像到底由哪几张拼图组成。

```bash
$ docker manifest inspect --verbose nginx:1.27-alpine | head -n 35
{
  "Ref": "docker.io/library/nginx:1.27-alpine",
  "Descriptor": {
    "mediaType": "application/vnd.oci.image.index.v1+json",
    "digest": "sha256:6b2a3c4d...",
    "size": 10294
  },
  "SchemaV2Manifest": {
    "schemaVersion": 2,
    "mediaType": "application/vnd.oci.image.manifest.v1+json",
    "config": {
      "mediaType": "application/vnd.oci.image.config.v1+json",
      "digest": "sha256:88a1f2c3...",
      "size": 7642
    },
    "layers": [
      {
        "mediaType": "application/vnd.oci.image.layer.v1.tar+gzip",
        "digest": "sha256:4abcf112...",
        "size": 3623819
      },
      {
        "mediaType": "application/vnd.oci.image.layer.v1.tar+gzip",
        "digest": "sha256:9d3e45a1...",
        "size": 14829104
      }
    ]
  }
}
```

请看上面输出里的 `layers` 数组：在仓库和网络传输协议（OCI Distribution Spec）里，所谓的每一「层」，既不是虚拟机那种块设备扇区镜像，也不是什么专有二进制格式，它本质上就是一个普普通通的 `tar.gz`（或 `tar.zst`）压缩归档包。第一层 `sha256:4abcf112...` 只有 `3.6 MB`，里面装着 Alpine 基础系统的目录骨架；第二层 `sha256:9d3e45a1...` 约 `14.8 MB`，里面装着编译安装好的 Nginx 二进制文件和默认配置增量。

不过，如果你仔细看上面 JSON 输出里的 `Descriptor.mediaType`，会发现它既不是直接指向一个文件清单，也不是只包含一层哈希。在真实生产环境里，为了同时支持 `linux/amd64` 服务器和 `linux/arm64`（例如 AWS Graviton 或鲲鹏）节点，以及解决镜像「传输压缩态」和「本地解压运行态」的身份识别问题，OCI 镜像规范（OCI Image Spec）足足设计了四级对象结构与三套哈希体系。

我们先看四级对象寻址链的起点——OCI Image Index（镜像索引，媒体类型为 `application/vnd.oci.image.index.v1+json`，在早期 Docker Schema 2 中叫作 Manifest List）。当我们在集群里写下 `nginx:1.27-alpine` 这个镜像标签时，Registry 返回的通常不是某一台机器能直接运行的清单，而是一份索引目录，里面按 `platform` 字段（`os`、`architecture`、`variant`）列出了 `amd64`、`arm64` 等多个不同 CPU 架构对应的 `Image Manifest` 摘要指针。

节点上的 `containerd` 拿到 Image Index 后，先按宿主机自己的 CPU 架构选出匹配的那一条 `digest`，再去拉取第二级对象 Image Manifest（`application/vnd.oci.image.manifest.v1+json`）。这份 Manifest 同样不包含任何业务文件，只充当这张特定架构镜像的「装船清单」：它向上指向唯一一份 `config` 描述符，向下按从底层到顶层的顺序排列出一个 `layers` 数组。

紧接着被拉下来的是第三级对象 Image Config（`application/vnd.oci.image.config.v1+json`）。它记录了容器启动时要用到的全部运行时配置（比如 `Env`、`Cmd`、`Entrypoint`、`WorkingDir`、`User`），还有一条极易被初学者忽略、却决定了本地快照器能否复用缓存的核心数组：`rootfs.diff_ids`。

这里非常值得停下来反问一句：既然 Manifest 的 `layers` 数组里已经清清楚楚列出了每一层压缩包的 `digest`，为什么 Image Config 里还要多此一举再存一遍 `rootfs.diff_ids`，甚至 `containerd` 内部还要再额外算一个叫 `ChainID` 的哈希呢？

原因其实非常现实，因为单一哈希根本扛不住跨压缩算法复用和父层血缘隔离这两个硬需求，这三类哈希各自守着完全不同的边界：

- `Blob Digest`（压缩层传输摘要）：等于对单个 `tar.gz` 或 `tar.zst` 压缩包字节流计算出的 SHA256。它出现在 Image Manifest 的 `layers[*].digest` 中，用来在网络下载时校验数据零篡改，也是 `containerd` 内容仓库（`/var/lib/containerd/io.containerd.content.v1.content/blobs/sha256/`）存放原始压缩包的寻址主键。但它有个致命局限：同一份未压缩的 `tar` 目录树，只要用 `gzip -6` 和 `gzip -9` 分别压缩，或者改用 `zstd` 重新打包，算出来的 `Blob Digest` 就会面目全非。
- `DiffID`（解压层内容摘要）：等于对解压剥离压缩算法外壳后的纯 `tar` 归档流计算出的 SHA256。它记录在 Image Config 的 `rootfs.diff_ids` 数组里，保证无论上游用什么压缩格式搬运，只要解压后文件序列完全一致，本地就已经命中同一份 `DiffID`。但它依然无法独自充当运行态文件系统缓存的主键——试想同一个仅仅修改了 `/etc/nginx/nginx.conf` 的配置层 `DiffID_X`，分别叠在 `Alpine 3.19` 和 `Debian 12` 底座上面，最终合成出来的根目录树截然不同，只认单层 `DiffID` 会把两棵完全不同的目录树混为一谈。
- `ChainID`（累加父层计算的快照链标识）：正是为了把「当前层内容」和「它脚下的整串祖先层」焊死在一起，OCI 规范定义了递推公式——对于最底部的第 `0` 层，`ChainID(L0) = DiffID(L0)`；而对于第 `n` 层（`n >= 1`），`ChainID(Ln) = SHA256(ChainID(Ln-1) + " " + DiffID(Ln))`（注意中间严格保留一个半角空格）。**只有 `ChainID` 才能唯一锚定有序叠加的只读目录树栈，它是本地快照器识别缓存的真实主键。**

为了让你在宿主机上亲手走通这四级对象和三套哈希的映射关系，我们直接登录一台运行 `containerd` 的节点，用 `ctr -n k8s.io content get` 把一份真实的 `nginx:1.27-alpine` 索引、清单、配置和本地快照目录一条龙查出来：

```bash
# 1. 查看本地已拉取镜像的顶层索引摘要（Target Digest）
$ ctr -n k8s.io images ls name~=nginx | head -n 2
REF                                    TYPE                                              DIGEST
docker.io/library/nginx:1.27-alpine    application/vnd.oci.image.index.v1+json           sha256:6b2a3c4d1180...

# 2. 读取 Image Index，筛选出 linux/amd64 架构对应的 Image Manifest 摘要
$ ctr -n k8s.io content get sha256:6b2a3c4d1180... | jq '.manifests[] | select(.platform.architecture=="amd64")'
{
  "mediaType": "application/vnd.oci.image.manifest.v1+json",
  "digest": "sha256:2f9c8a71b034...",
  "size": 1852,
  "platform": { "architecture": "amd64", "os": "linux" }
}

# 3. 读取该架构的 Image Manifest，拿到 config 与各层的压缩态 Blob Digest
$ ctr -n k8s.io content get sha256:2f9c8a71b034... | jq '{config: .config.digest, layers: [.layers[].digest]}'
{
  "config": "sha256:88a1f2c3d901...",
  "layers": [
    "sha256:4abcf112e509...",
    "sha256:9d3e45a17c22..."
  ]
}

# 4. 读取 Image Config，核对解压态的 rootfs.diff_ids（与 layers 顺序一一对应）
$ ctr -n k8s.io content get sha256:88a1f2c3d901... | jq '.rootfs.diff_ids'
[
  "sha256:72e830a4dff5...",
  "sha256:a1b2c3d4e5f6..."
]

# 5. 按 OCI 公式手算第 2 层的 ChainID，并到快照器里验证父子链与磁盘挂载路径
$ printf "sha256:72e830a4dff5... sha256:a1b2c3d4e5f6..." | sha256sum
5e4d3c2b1a09...  -

$ ctr -n k8s.io snapshots info sha256:5e4d3c2b1a09...
{
    "Name": "sha256:5e4d3c2b1a09...",
    "Parent": "sha256:72e830a4dff5...",
    "Kind": "Committed"
}

$ ctr -n k8s.io snapshots mounts /tmp/inspect-mnt sha256:5e4d3c2b1a09...
mount -t overlay overlay -o ro,lowerdir=/var/lib/containerd/io.containerd.snapshotter.v1.overlayfs/snapshots/28/fs:/var/lib/containerd/io.containerd.snapshotter.v1.overlayfs/snapshots/27/fs /tmp/inspect-mnt
```

把上面第 1 步到第 5 步的输出串起来看，整套镜像解包校验与目录映射逻辑就再也没有任何黑盒了：第 3 步看到的 `layers` 是网络传输用的 `Blob Digest`，而第 4 步看到的 `diff_ids` 才是解压后 `tar` 流的真实指纹。

顺便多留意一句 `Image Config` 里的 `history` 数组：我们在第 4 步查看配置 JSON 时，如果把 `.history` 字段也一起打印出来，常常会发现 `history` 里的条目数比 `rootfs.diff_ids` 多出好几条，并且多出来的记录上明明白白写着 `"empty_layer": true`。这正是因为 Dockerfile 里的 `ENV`、`WORKDIR`、`CMD`、`USER` 等元数据指令只改写配置本身、根本不生成任何文件系统层，所以 `Config` 会把它们的构建履历记进 `history` 却不向 `diff_ids` 追加哈希，从而保证 `layers` 数组和 `diff_ids` 数组在长度和顺序上永远严格一一对应。

随后第 5 步用 `printf` 把第 0 层的 `ChainID`（即 `72e830a4...`）与第 1 层的 `DiffID`（`a1b2c3d4...`）中间隔一个空格拼接后求 SHA256，算出来的 `sha256:5e4d3c2b1a09...` 分毫不差地命中了 `ctr snapshots info` 里的 `Name`，它的 `Parent` 也稳稳指向第 0 层的哈希，而 `snapshots mounts` 最终把这两把哈希钥匙翻译成了宿主机物理磁盘上 `snapshots/28/fs` 与 `snapshots/27/fs` 这两个实体文件夹。

下面这张图先帮你把从 `Image Index` 到 `ChainID` 与本地快照目录的四级寻址及三套哈希关系理顺。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    IDX["Image Index<br/>（多架构路由：amd64 / arm64）"] -->|"按 platform 选中"| MAN["Image Manifest<br/>（特定架构装船清单）"]
    MAN -->|"config.digest"| CFG["Image Config<br/>（启动参数 + rootfs.diff_ids）"]
    MAN -->|"layers.digest<br/>Blob Digest（压缩包）"| BLOB["content/blobs/sha256<br/>（校验网络传输与存储）"]
    BLOB -->|"unpack 解压校验"| DIFF["DiffID<br/>（纯 tar 流 SHA256）"]
    CFG -.->|"比对 rootfs.diff_ids"| DIFF
    DIFF -->|"逐层累加父链计算<br/>SHA256(ParentChainID + ' ' + DiffID)"| CHAIN["ChainID<br/>（唯一标识有序层栈）"]
    CHAIN -->|"meta.db 映射"| DISK["snapshots/27/fs, 28/fs<br/>（磁盘实体只读层目录）"]

    classDef idx fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef cfg fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef hash fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef disk fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class IDX,MAN idx
    class CFG,BLOB cfg
    class DIFF,CHAIN hash
    class DISK disk
```

图 2 OCI Image Index、Manifest、Config 与三类哈希到 Snapshotter 磁盘目录的寻址映射

如上图所示，`Blob Digest` 管网络传输，`DiffID` 管纯内容去重，而 `ChainID` 管有序层栈的本地快照寻址，三者各司其职才让不同仓库、不同压缩算法打包出来的层得以在节点上安全地共享复用。我们直接去看一眼宿主机上 `containerd` 对应 `snapshots/` 目录的真实文件布局，整个物理存储现场就彻底透明了：

```bash
$ ls -l /var/lib/containerd/io.containerd.snapshotter.v1.overlayfs/snapshots/
27/fs/    # ChainID sha256:72e830a4... 对应的第 1 层只读目录树（Alpine 基础文件）
28/fs/    # ChainID sha256:5e4d3c2b... 对应的第 2 层只读目录树（Nginx 增量文件）
105/fs/   # 某运行中容器专属的可写上层目录（初始为空）
```

请注意这里的关键转折：此刻在硬盘上躺着的是三个彼此分离的普通文件夹 `27/fs`、`28/fs` 和 `105/fs`，而容器里跑起来的 `nginx` 进程却需要看到一棵完整统一、既能读取前两层文件又能在 `/var/log/nginx` 里正常新建和修改文件的单一根目录 `/`。

到底是谁在内核文件系统层面把这几座互相独立的文件夹严丝合缝地「合并叠放」成了一棵完整的目录树呢？答案正是联合文件系统（UnionFS），以及现代 Linux 内核里唯一的主线默认实现——OverlayFS。

下面这张图串联起了容器镜像从远程仓库的压缩层 `tar` 包、经由 `containerd` 快照器解包写入磁盘、最终通过联合挂载合成为运行态容器 `rootfs` 的全链路。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    REG["OCI Registry<br/>（Manifest + Config + gzip/zstd 层）"] -->|"1. 校验 digest 并按层拉取<br/>已存在层自动跳过"| SNAP["containerd Snapshotter<br/>（解压并校验 diff_id）"]
    SNAP --> L1["snapshots/27/fs/<br/>（Layer 1：只读目录树）"]
    SNAP --> L2["snapshots/28/fs/<br/>（Layer 2：只读目录树）"]
    UP["snapshots/105/fs/<br/>（容器专属可写层：初始为空）"]
    L1 & L2 & UP -->|"2. mount -t overlay 联合挂载"| MERGED["容器 merged 统一视图<br/>（经 pivot_root 切换为容器 /）"]

    classDef reg fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef snap fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef rw fill:#44475a,stroke:#ff79c6,color:#f8f8f2
    classDef view fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class REG,SNAP reg
    class L1,L2 snap
    class UP rw
    class MERGED view
```

图 3 从 OCI 镜像压缩层到 containerd 快照存储与容器统一 rootfs 的组装链路

从上图中不难看出，镜像分层复用与容器毫秒启动的秘密，全都要落到最底层那个 `mount -t overlay` 联合挂载动作上。接下来，我们就直接钻进 Linux VFS 层，把 OverlayFS 的四个核心目录和三条核心 I/O 路径彻底摸透。

## OverlayFS 四目录模型与核心机制：读取、Copy-on-Write 与 Whiteout

在深入了解 OverlayFS 的细节之前，有必要先交代一段极简的演进背景：早期的 Docker 最初依赖的是名叫 AUFS（Another UnionFS）的联合文件系统，虽然功能丰富，但因为与内核 VFS 耦合过深、可维护性受质疑，AUFS 始终未能被 Linux 主线内核接纳，只靠 Debian/Ubuntu 自己打补丁支持，直接导致当年在 RHEL/CentOS 上运行 Docker 痛苦不堪。

直到 2014 年底 Miklos Szeredi 主导设计的极简实现 OverlayFS 正式合入 Linux 3.18 主线内核，并在 2016 年的 Linux 4.0 解除了单层限制支持任意多层 `lowerdir` 叠加（即 Docker `overlay2` 驱动与 `containerd` 默认的 `overlayfs` snapshotter），容器存储驱动的分裂时代才彻底画上句号。

理解 OverlayFS 的工作原理，只需要把下面这叠「透明胶片」的模型装进脑子里：假设你有两三张透明塑料胶片，每张上面画着部分目录和文件，把它们叠在一起从正上方往下看，所有文件并列呈现，而如果上下两张胶片在同一个路径位置都画了东西，上面的胶片就会直接遮住下面的胶片。

为了在 Linux 内核里精确表达这组叠加关系，OverlayFS 设计了分工极其明确的四个核心目录对象，我先把它们在宿主机与容器运行时中的对应关系列在下面这张表里：

| 目录参数名 | 读写权限属性 | 核心职责与叠加优先级 | 在容器运行时中的真实对应物 |
| :--- | :--- | :--- | :--- |
| `lowerdir` | 严格只读 | 存放基础层，支持用冒号串联多层（从左到右优先级递减） | 镜像解包出来的各只读层目录树（如 `28/fs:27/fs`） |
| `upperdir` | 可读可写 | 承接一切新建文件、写时复制副本与删除遮蔽标记 | 单个运行中容器专属的可写层（如 `105/fs`） |
| `merged` | 统一挂载视图 | 进程最终看到的合并目录，优先呈现 `upperdir` 后呈现 `lowerdir` | 容器经过 `pivot_root` 切换后的根目录 `/` |
| `workdir` | 内部临时工作区 | 内核执行原子文件重命名与 `copy-up` 时的中转目录，必须与 `upperdir` 同文件系统 | 运行时为该容器单独配对的同盘空工作目录 |

需要特别留意 `workdir` 这项看似多余的要求：为什么 OverlayFS 非要强制你在挂载时提供一个和 `upperdir` 处于同一个底层文件系统挂载点下的空 `workdir`？原因就在原子性上——当内核把一个来自 `lowerdir` 的大文件复制到 `upperdir` 时，万一复制到一半突然断电或者进程被强杀，`upperdir` 里就会留下一个残缺损坏的半成品文件。

有了同盘的 `workdir`，内核就可以先把数据完整复制并写入 `workdir` 里的临时文件上，全部校验写完后再通过同一个文件系统内部的原子 `rename()` 瞬间移入 `upperdir`，从而彻底杜绝半成品暴露给用户视图。

接下来，我们直接在宿主机 `/tmp/ovl-lab` 下建好四个真实目录，用一条原生的 `mount -t overlay` 命令把读、写、删三条路径全部走一遍，眼见为实。

```bash
# 1. 准备两层只读镜像层（lower2 在上、lower1 在下）、可写层 upper、工作区 work 和挂载点 merged
$ mkdir -p /tmp/ovl-lab/{lower1,lower2,upper,work,merged}
$ echo "v1 from lower1" > /tmp/ovl-lab/lower1/base.conf
$ echo "v1 from lower1" > /tmp/ovl-lab/lower1/shared.txt
$ echo "v2 override in lower2" > /tmp/ovl-lab/lower2/shared.txt
$ echo "to be deleted" > /tmp/ovl-lab/lower2/obsolete.log

# 2. 挂载 OverlayFS（注意：lowerdir 冒号左边优先级更高，因此 lower2 遮盖 lower1）
$ mount -t overlay overlay \
    -o lowerdir=/tmp/ovl-lab/lower2:/tmp/ovl-lab/lower1,upperdir=/tmp/ovl-lab/upper,workdir=/tmp/ovl-lab/work \
    /tmp/ovl-lab/merged

# 3. 验证【读路径】：upper 无文件，按 lower2 -> lower1 顺序查找命中
$ ls /tmp/ovl-lab/merged/
base.conf  obsolete.log  shared.txt
$ cat /tmp/ovl-lab/merged/shared.txt
v2 override in lower2
```

第一步实验验证了读路径：当进程读取 `/merged/shared.txt` 时，内核先去 `upperdir` 找（未命中），随后按照 `lowerdir` 从左到右的顺序先查 `lower2` 后查 `lower1`，一旦命中 `lower2/shared.txt` 就直接返回内容，天然遮盖掉了下层 `lower1` 里的同名旧文件。

这也顺带解释了一个性能常识：如果一个容器镜像被人为堆砌了上百层 `lowerdir`，哪怕每次只打开一个不存在的配置文件，VFS 也要沿着漫长的层链逐个查一遍，路径查找耗时自然随之上涨。

现在，我们接着在同一个挂载视图上动手验证写路径（`copy-up` 写时复制）与删路径（`whiteout` 逻辑遮蔽）：

```bash
# 4. 验证【写路径】：向来自只读层 lower1 的 base.conf 追加一行内容，触发 copy-up
$ echo "appended in container" >> /tmp/ovl-lab/merged/base.conf

$ cat /tmp/ovl-lab/lower1/base.conf
v1 from lower1
$ ls -l /tmp/ovl-lab/upper/
-rw-r--r-- 1 root root 37 Dec 16 15:10 base.conf

# 5. 验证【删路径】：删除来自只读层 lower2 的 obsolete.log，触发 whiteout
$ rm /tmp/ovl-lab/merged/obsolete.log

$ ls -la /tmp/ovl-lab/upper/
c--------- 2 root root 0, 0 Dec 16 15:11 .wh.obsolete.log
-rw-r--r-- 1 root root 37 Dec 16 15:10 base.conf
$ ls /tmp/ovl-lab/lower2/
obsolete.log  shared.txt
$ ls /tmp/ovl-lab/merged/
base.conf  shared.txt
```

请盯紧上面第 4 步和第 5 步的输出结果，这里面藏着理解容器文件系统行为的全部底层密码。

先看第 4 步的 `copy-up`（写时复制）机制。因为 `lower1` 是全体容器共享的只读镜像层，内核绝对不允许容器直接去修改 `lower1/base.conf` 的原始内容。

因此，当你试图在 `/merged/base.conf` 上追加哪怕一个字节（或者仅仅执行一次 `chmod`、`chown` 修改它的文件权限和属主元数据）时，OverlayFS 就会触发一次 `copy-up` 动作：内核先通过 `workdir` 把整个 `base.conf` 完整复制一份到 `upperdir` 中，随后才把你追加的 `"appended in container"` 写进 `upperdir/base.conf` 里，而底层的 `lower1/base.conf` 依然保持原封不动。

**需要高度警惕的是：`copy-up` 针对的是「整文件级别」的复制，而不是数据块级别的增量复制。**

这意味着什么呢？假设你的镜像层里不小心打进了一个 `1 GB` 的 SQLite 数据库文件或大型索引文件，容器启动后只要业务代码对这个文件的头部修改了仅仅 `100` 个字节，容器的启动瞬间就会被迫卡死在一次 `1 GB` 的全量同步磁盘拷贝里，同时还会打破原有的 Page Cache 映射以及文件硬链接关系。

至于在容器内直接新建的文件（原本不存在于任何 `lowerdir` 中），则会直接写入 `upperdir`，不触发任何 `copy-up` 拷贝，速度几乎等同于原生宿主机文件。

再看第 5 步的 `whiteout`（白色遮罩）机制。既然 `lower2` 是只读层，那么在容器里敲下一句 `rm /merged/obsolete.log` 时，内核总不能跑去把所有容器共享的 `lower2/obsolete.log` 物理删掉吧？

OverlayFS 的解决方案非常巧妙：它在 `upperdir` 的同一目录路径下，偷偷创建了一个文件类型为字符设备（`c---------`）、主次设备号永远固定为 `0, 0`、文件名以 `.wh.` 开头的特殊占位文件——`.wh.obsolete.log`。当内核下一次再遍历合并 `/merged/` 目录视图时，只要在 `upperdir` 里扫到了 `.wh.obsolete.log` 这枚 `0:0` 字符设备，就会立刻拦截并把下面所有 `lowerdir` 里的同名文件 `obsolete.log` 全部隐藏起来。

这样一来，你在 `merged` 视图里再也看不见 `obsolete.log` 了，可回头一看 `lower2/`，原文件其实还好端端地躺在磁盘上，一个字节都没有减少。

不过，单文件遮蔽用 `.wh.<name>` 很好理解，但如果容器里执行的是「删掉来自下层的整个目录，紧接着又建一个同名新目录」呢？更有甚者，如果容器直接执行 `mv` 把 `lowerdir` 里装着一万个文件的旧目录重命名成新目录，内核又该如何收场呢？

这就是 OverlayFS 内核设计里最见功力的三项进阶机制：`opaque` 目录遮蔽、`redirect_dir` 目录重命名，以及 `metacopy=on` 仅元数据 `copy-up`。我们依然直接在刚才挂载好的 `/tmp/ovl-lab` 实验环境里敲几行命令，亲眼把这三项内核标记拆出来看看：

```bash
# 1. 准备下层目录及其内部旧文件，重新挂载并开启 redirect_dir=on,metacopy=on 观察内核标记
$ umount /tmp/ovl-lab/merged
$ mkdir -p /tmp/ovl-lab/lower1/app-dir /tmp/ovl-lab/lower1/legacy-dir
$ echo "old file in lower" > /tmp/ovl-lab/lower1/app-dir/secret.conf
$ dd if=/dev/zero of=/tmp/ovl-lab/lower1/legacy-dir/big.bin bs=1M count=20 status=none
$ mount -t overlay overlay \
    -o lowerdir=/tmp/ovl-lab/lower2:/tmp/ovl-lab/lower1,upperdir=/tmp/ovl-lab/upper,workdir=/tmp/ovl-lab/work,redirect_dir=on,metacopy=on \
    /tmp/ovl-lab/merged

# 2. 验证 opaque 目录遮蔽：删除旧目录并重建同名目录，查看 trusted.overlay.opaque
$ rm -rf /tmp/ovl-lab/merged/app-dir && mkdir /tmp/ovl-lab/merged/app-dir
$ getfattr -d -m trusted.overlay /tmp/ovl-lab/upper/app-dir
# file: tmp/ovl-lab/upper/app-dir
trusted.overlay.opaque="y"

# 3. 验证 redirect_dir 目录重命名：把 lower1 的 legacy-dir 改名为 active-dir
$ mv /tmp/ovl-lab/merged/legacy-dir /tmp/ovl-lab/merged/active-dir
$ ls -la /tmp/ovl-lab/upper/
c--------- 1 root root 0, 0 Dec 16 15:20 .wh.legacy-dir
drwxr-xr-x 2 root root 4096 Dec 16 15:20 active-dir
$ getfattr -d -m trusted.overlay /tmp/ovl-lab/upper/active-dir
# file: tmp/ovl-lab/upper/active-dir
trusted.overlay.redirect="/legacy-dir"

# 4. 验证 metacopy=on：仅改 20 MB 文件权限，观察 upperdir 真实大小与标记
$ chmod 755 /tmp/ovl-lab/merged/active-dir/big.bin
$ ls -lh /tmp/ovl-lab/upper/active-dir/big.bin
-rwxr-xr-x 1 root root 20M Dec 16 15:21 big.bin
$ du -sh /tmp/ovl-lab/upper/active-dir/big.bin
4.0K    /tmp/ovl-lab/upper/active-dir/big.bin
$ getfattr -d -m trusted.overlay /tmp/ovl-lab/upper/active-dir/big.bin
# file: tmp/ovl-lab/upper/active-dir/big.bin
trusted.overlay.metacopy=""
```

盯紧上面第 2 步到第 4 步 `getfattr` 与 `du` 吐出来的几行核心输出，三条内核级设计密码立刻一目了然。

先看第 2 步的 `trusted.overlay.opaque="y"` 目录遮蔽机制。当你执行 `rm -rf /merged/app-dir` 再立刻 `mkdir /merged/app-dir` 时，如果 OverlayFS 不加标记，下一次读取 `/merged/app-dir` 就会把下层 `lower1/app-dir/secret.conf` 重新「复活」出来。为此，内核在新建出来的 `upperdir/app-dir` 目录 inode 上打了一枚扩展属性（xattr）`trusted.overlay.opaque="y"`，等于立起一道单向防穿透屏障：合并视图只要查到这一层就彻底截断，绝不再向下层同名目录透查半步。

需要注意一个很讲究的格式转换细节：当镜像构建工具把刚才那个 `upperdir` 打包成标准 OCI `tar` 镜像层时，由于早期 POSIX `tar` 格式和跨文件系统环境未必能完整携带特定内核扩展属性，OCI 镜像规范规定在归档阶段要把 `trusted.overlay.opaque="y"` 翻译成该目录内部一个名为 `.wh..wh..opq` 的零字节占位文件；等到节点上的 `containerd` 再次把这层 `tar` 包解进 `snapshots/<id>/fs` 时，快照器识别到 `.wh..wh..opq` 后又会悄悄把它还原成目录上的 `trusted.overlay.opaque="y"` 属性，两套形态之间就是这样严丝合缝切换的。

再看第 3 步的 `redirect_dir` 目录重命名机制。在 Linux 4.10 之前，OverlayFS 面对 `mv /merged/legacy-dir /merged/active-dir` 这种涉及下层合并目录的重命名操作时，只能干脆利落地返回 `EXDEV`（Invalid cross-device link）错误，逼着 `mv`、`dpkg` 或 `yum` 退化成在用户态递归拷贝 `legacy-dir` 里的上万个文件并留下成片 `.wh.*` 遮蔽，瞬间引发惊人的写放大。

而开启 `redirect_dir=on` 之后，内核在 `upperdir` 里只新建了一个空目录 `active-dir`，给它打上 `trusted.overlay.redirect="/legacy-dir"` 指回原来的下层路径，再在原位留下一枚 `.wh.legacy-dir` 遮住旧名字，就把一次 $O(N)$ 级别的全目录文件拷贝压缩成了一次 $O(1)$ 级别的元数据重命名。不过也要注意它的边界代价：如果带有 `trusted.overlay.redirect` 的目录将来被提交成只读镜像层继续叠放，下层内核栈必须以 `redirect_dir=follow` 或 `on` 模式挂载才能正确解析跨层重定向路径，所以容器运行时在默认挂载策略和提交层 `diff` 算法上对 `redirect_dir` 的启用往往格外审慎。

最后看第 4 步的 `metacopy=on` 仅元数据 `copy-up` 机制，它直击容器镜像里最经典的一个空间与 I/O 噩梦。设想你的业务镜像里打包了一个 `500 MB` 的二进制程序或 AI 权重文件，容器启动脚本顺手执行了一句 `chmod +x` 或 `chown -R app:app`——在默认 `metacopy=off` 模式下，哪怕你一个字节的内容都没改，OverlayFS 也必须先把整整 `500 MB` 的文件内容全量复制到 `upperdir`，再修改副本 inode 的权限位。

而从 Linux 4.19 引入的 `metacopy=on` 选项彻底拆开了元数据与数据通道：上面命令输出里 `ls -lh` 显示 `big.bin` 逻辑大小还是 `20M`，但用 `du -sh` 测量实际磁盘占用却只有区区 `4.0K`，正是因为内核在 `upperdir` 里只写了一个带有 `trusted.overlay.metacopy`（及指向下层 inode 句柄的 `trusted.overlay.origin`）的空外壳 inode，把真正的 `20 MB` 文件数据继续留给 `lowerdir` 直接提供读取；只有等到业务进程真以 `O_WRONLY` 或 `O_RDWR` 打开它修改字节内容时，内核才会补做最后那次数据块拷贝。

不过 `metacopy=on` 并非没有前提：它在内核挂载参数上强制依赖 `redirect_dir=on` 且与 `nfs_export=on` 互斥，构建期也依然要配合 `COPY --chown` 才能避免镜像层膨胀。

这是因为，如果 Dockerfile 里还是习惯性地写 `RUN chown -R app:app /app`，构建器把 `upperdir` 提交打包成标准 OCI `tar` 层时，为了兼容所有消费端依然必须把改过属主的大文件完整塞进新层归档里；只有改用 `COPY --chown=app:app` 在拷贝进层的瞬间直接写入目标属主，才能同时在镜像体积和运行时开销两头省下这笔账。另外在现代 `containerd` 的默认 `overlayfs` 挂载参数里，你通常还会看到 `index=off` 这个开关——它的作用是关闭内核对跨层硬链接的索引校验，从而允许上层镜像快照目录在迁移或重建后依然能够顺畅复用，避免因为下层目录 inode 编号变化而拒绝挂载。

为了让你把 OverlayFS 的读、写（`copy-up`）、删（`whiteout`）三条核心链路一图打尽，我把它们画在了下面这张机制图里。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart TD
    PROC["容器进程在 merged 视图发起文件操作"] -->|"1. 读 shared.txt"| RD["优先查 upperdir -> 未命中<br/>按序查 lower2 -> 命中直接返回"]
    PROC -->|"2. 改 base.conf（写 1 字节或 chmod）"| WR["触发 copy-up：整文件从 lower1 经 workdir<br/>原子复制到 upperdir 后再写入副本"]
    PROC -->|"3. 删 obsolete.log（rm）"| DEL["触发 whiteout：在 upperdir 创建<br/>0:0 字符设备 .wh.obsolete.log 遮蔽下层"]

    RD & WR & DEL --> LOWER["lowerdir（只读镜像层）<br/>所有原始文件与字节始终纹丝不动"]

    classDef proc fill:#44475a,stroke:#8be9fd,color:#f8f8f2
    classDef act fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef ro fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class PROC proc
    class RD,WR,DEL act
    class LOWER ro
```

图 4 OverlayFS 读路径查找、写时复制 copy-up 与 0:0 字符设备 whiteout 机制

从上图中不难看出，你在日常排障时只要敲下一条 `docker diff <container>`，终端吐出来的三种状态前缀，其实正好与上面的三条底层路径一一对应：`A`（Added）代表直接在 `upperdir` 新建的文件，`C`（Changed）代表在 `upperdir` 触发过 `copy-up` 的改动文件，而 `D`（Deleted）代表的正是 `upperdir` 里生成了 `.wh.*` 遮蔽标记的逻辑删除文件。如果某天你发现一个容器跑了半小时后 `docker diff` 里冒出大量几百 MB 的 `C` 记录，那就是典型的「把可变大文件打进镜像导致频繁 copy-up 放大」信号。

## 构建与运行的工程纪律：分层缓存、多阶段构建与极简镜像

弄明白了 OverlayFS 的 `copy-up` 与 `whiteout` 原理之后，许多原本令人费解的 Dockerfile 构建与镜像优化铁律，瞬间就从「死记硬背的最佳实践」变成了「根据底层机制推演出来的必然推论」。

我们先来看构建阶段到底发生了什么。当你在终端敲下 `docker build`（背后由现代默认构建引擎 BuildKit 驱动）逐行执行 Dockerfile 时，构建器实际上是在为你自动做一场流水线接力：针对每条会产生文件系统变更的指令（如 `RUN`、`COPY`、`ADD`），构建器都会临时拉起一个挂着之前所有层的沙箱容器执行这条指令，容器退出后把 `upperdir` 里新增和改写的文件系统增量打包固化成一个新的只读层（Layer）；至于 `ENV`、`WORKDIR`、`CMD`、`ENTRYPOINT` 这些纯元数据指令，则不会生成任何文件系统层，只负责改写镜像的 `Config` JSON 文件。

理解了这个「每条 `RUN` 生成一层不可变目录增量」的模型，你立刻就能看懂两条在日常构建里最值钱的工程纪律。

第一条纪律是：**跨层删除不仅无法减小镜像体积，反而因为追加白化遮罩把垃圾层永久留在了镜像里。**

设想有个新手写出下面这两行 Dockerfile：

```dockerfile
# 反例：先在上一层安装 200 MB 编译包，再在下一层删除——镜像体积一字节都没减
RUN apt-get update && apt-get install -y build-essential gcc
RUN make && apt-get purge -y build-essential && rm -rf /var/lib/apt/lists/*
```

根据上一节刚验证过的 `whiteout` 机制，第一条 `RUN` 已经把那 `200 MB` 的 `gcc` 编译工具链永久写进了 Layer N 的 tar 包里。

第二条 `RUN` 执行 `apt-get purge` 和 `rm -rf` 时，仅仅是在 Layer N+1 里面生成了一堆 `0:0` 字符设备白化遮罩（`.wh.*`）把上层文件藏了起来，仓库分发和节点拉取时，依然必须老老实实下载包含完整 `200 MB` 垃圾文件的 Layer N。

因此，同一阶段的「安装依赖 → 编译使用 → 清理临时文件」必须用 `&&` 写进同一条 `RUN` 指令里，让垃圾在层固化提交前就彻底消失；或者在 BuildKit 中直接挂载不写入最终镜像层的缓存卷 `RUN --mount=type=cache,target=/var/cache/apt`，把包管理器的下载缓存完全剥离出镜像层之外。

第二条纪律是「按变更频率从低到高排列构建指令，并善用 `.dockerignore`」。

构建器在决定能否命中缓存时采用的是链式校验：对 `RUN` 检查「父层哈希 + 命令字符串」，对 `COPY`/`ADD` 检查「父层哈希 + 复制文件的内容哈希」。只要前面某一层发生了缓存失效（哪怕只是你改了一行代码而把 `COPY . .` 写在了 `pip install` 或 `go mod download` 前面），后面所有层因为依赖的父层哈希变了，全部都要被迫失效重跑。

同时，如果项目根目录下没有 `.dockerignore` 挡住 `.git` 历史、本地日志和构建临时目录，每一次 `docker build` 不仅要先把几百 MB 无关上下文传给构建器，还会导致 `COPY . .` 每次都被无关文件的变动打穿缓存，甚至把 `.env` 密钥泄露进层历史里。

不过，即便是把单阶段 Dockerfile 的 `RUN` 合并与缓存顺序做到极致，只要你的应用是 Go、Rust、Java 或 C++ 等编译型语言，单阶段构建依然躲不开一个根本矛盾：编译期需要的 SDK 工具链动辄上 GB，而运行期其实只需要一个编译好的二进制文件或精简运行时。

于是，**多阶段构建的核心，是把包含编译器的构建车间与只带运行制品的交付集装箱彻底拆开。**

```dockerfile
# 第一阶段（builder）：包含完整 Go 编译工具链与源码（约 800 MB，仅活在构建期）
FROM golang:1.23 AS builder
WORKDIR /src
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -ldflags="-s -w" -o /out/order-svc ./cmd/server

# 第二阶段（runtime）：切到无 Shell 的极简 distroless 底座（最终产物仅约 15 MB）
FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=builder /out/order-svc /order-svc
USER nonroot:nonroot
ENTRYPOINT ["/order-svc"]
```

请看清上面这段多阶段构建是如何把「出厂车间」和「交付集装箱」彻底分开的：第一阶段用 `golang:1.23` 完整拉取依赖并编译出静态链接的 `/out/order-svc` 二进制文件；随后 `FROM gcr.io/distroless/static-debian12:nonroot` 另起炉灶，仅用一条 `COPY --from=builder` 把那唯一一个二进制制品跨阶段搬运过来，第一阶段近 `800 MB` 的源代码、编译器和临时缓存全部在构建结束后被直接抛弃，不会进入最终镜像的哪怕一层。

为了让你直观感受到多阶段构建前后镜像结构与体积的悬殊差距，我把这两者的层组装流程画成了下面这张对比图。

```mermaid
%%{init: {'theme': 'dracula'}}%%
flowchart LR
    subgraph S1["Stage 1: builder 构建期车间（约 800 MB，不发布）"]
        direction TB
        B1["golang:1.23 基础 SDK 层"] --> B2["go mod 依赖与源码层"] --> B3["go build 产出 /out/order-svc"]
    end

    subgraph S2["Stage 2: runtime 最终交付镜像（约 15 MB，推送仓库）"]
        direction TB
        R1["distroless/static 基础层<br/>（含 CA 证书 / tzdata / nonroot 用户，无 Shell）"] --> R2["复制进来的 /order-svc 二进制层"]
    end

    B3 -->|"COPY --from=builder<br/>仅提取最终单一制品"| R2

    classDef s1 fill:#44475a,stroke:#ffb86c,color:#f8f8f2
    classDef s2 fill:#44475a,stroke:#50fa7b,color:#f8f8f2

    class B1,B2,B3 s1
    class R1,R2 s2
```

图 5 多阶段构建剥离编译期工具链、交付 distroless 极简运行镜像的工程链路

从上图中不难看出，真正决定一个生产镜像应该选哪种底座，其实取决于你对体积、调试便利性与攻击面三者之间的权衡：

- `scratch` 空镜像是绝对的体积下限，它实际上连一个字节的文件系统包都不存在，适合像 Go（`CGO_ENABLED=0`）或静态编译 Rust 这类零外部共享库依赖的程序。不过在使用 `scratch` 时必须自己把 `/etc/ssl/certs/ca-certificates.crt` 根证书、`/etc/passwd` 非特权用户定义以及时区数据 `tzdata` 拷贝进去，否则程序一旦访问 HTTPS 接口或查时区就会报错崩溃。
- `distroless` 镜像（由 Google 维护）正是在 `scratch` 之上补全了那一层最克制的运行期必需品——包括 CA 证书、基础用户配置、时区文件以及（非静态版本中的）`glibc` 动态库，同时刻意剔除了 `/bin/sh`、`bash`、`apt`/`apk` 包管理器以及所有系统工具。由于里面既没有 Shell 也没有包管理器，即使线上应用出现远程命令执行漏洞，攻击者也找不到反弹 Shell 或下载恶意脚本的载体，高危 CVE 扫描数量往往直接清零；而在确实需要线上诊断时，只需借助 Kubernetes `kubectl debug --target` 拉起一个挂载了排障工具的临时容器，就能透过共享命名空间进场排障。
- `alpine` 镜像体积通常控制在几 MB 左右，自带 `apk` 和精简 Shell，兼容传统脚本调试习惯。但它底层采用的是轻量级的 `musl libc` 而非主流 Debian/RHEL 系的 `glibc`——对于纯静态或简单程序通常没问题，可一旦运行依赖特定 `glibc` 行为的 Python C 扩展（例如部分科学计算轮子或预编译闭源库），或者高并发下遇到 `musl` DNS 解析器早期的差异或小栈默认大小（默认线程栈远小于 glibc）时，依然可能引发隐蔽的兼容性异常，切换前务必做好回归验证。

容器的镜像分层与 OverlayFS 联合挂载机制讲到这里已经非常完整了。但在收束全文之前，我必须帮你划清最后一道在真实线上业务里交过最多学费的边界：**容器可写层只是临时工作区，所有持久化状态和大量写操作都必须绕开 OverlayFS 交给独立 Volume。**

很多刚刚把 MySQL、PostgreSQL、Kafka 或 Elasticsearch 迁进容器的团队，都会犯同一个看起来顺理成章的错误：直接拿官方镜像跑一个容器，什么挂载卷也不配，或者直接把库文件初始化路径留在容器镜像内部路径里。跑了几天后，运维就会接连撞上四记重拳。

第一记重拳是数据随容器销毁而蒸发。OverlayFS 的 `upperdir` 在生命周期上与单个容器实例死死绑定——只要这个容器因为镜像升级触发滚动更新、或者被调度器从当前节点驱逐重建，旧容器对应的 `105/fs` 可写层就会被运行时连根清理干净，所有存在可写层里的业务数据瞬间归零。

第二记重拳是 `copy-up` 与层翻译带来的性能与 POSIX 语义陷阱。如果数据库镜像初始化时已经在只读层放好了表空间或索引文件，业务启动第一次改写就会撞上整文件 `copy-up` 的秒级延迟尖刺；即便数据文件是运行期新建在 `upperdir` 里的，由于所有读写和 `fsync()` 都要穿过 OverlayFS 的目录树叠加翻译层，加上镜像层与容器可写层通常挤在宿主机同一块系统盘上与镜像拉取争抢 IOPS，随机小写入延迟与吞吐抖动会比直连原生文件系统或独立块设备明显劣化。

除此之外，在早期老内核或特定挂载选项下的 OverlayFS 环境里，跨层目录执行 `rename()` 可能抛出 `EXDEV` 错误，要求上层应用降级为复制再删除；而针对只读 `lowerdir` 文件触发的 `copy-up` 也会直接打断原有硬链接的同一 inode 指向，依赖硬链接去重的工具或 `inotify` 文件变更监听热重载程序，经常在 OverlayFS 上莫名其妙失灵。

第三记重拳是节点磁盘被可写层无限撑爆的稳定性事故。如果容器内应用把滚动切分的巨型日志源源不断地往可写层本地目录（例如 `/var/log/app.log`）里面写，整个容器的 `upperdir` 会把宿主机 `/var/lib/containerd` 所在分区的磁盘空间彻底吃干，继而触发 kubelet `DiskPressure` 节点压力驱逐，把同一台机器上其他几十个完全无辜的 Pod 一并赶下线。

第四记重拳则更隐蔽，却在 Node.js 前端构建机、Python AI 推理集群和 CI 构建节点上频繁炸响：磁盘空间明明还剩一大半，节点却可能因为海量小文件耗尽 `inode` 而彻底拒绝创建容器。

因为 OverlayFS 并不是把镜像装进一块单独的虚拟磁盘块文件里，它的每一层 `lowerdir`、每一份 `copy-up` 副本甚至每一个 `0:0` 字符设备白化遮罩（`.wh.*`），都要实实在在消耗宿主机 `/var/lib/containerd` 底层分区上的一个独立 `inode` 编号。只要节点上累积了几套带着数十万小文件的 `node_modules` 或 Python `venv` 镜像，或者某个业务容器在 `/tmp` 里疯狂生成上百万个零字节临时缓存文件，整个 ext4 分区的 `inode` 池就会在磁盘容量还剩一半时提前枯竭，导致 `PullImage` 解压和容器写入全部抛出 `no space left on device`（`ENOSPC`）报错。

在线上遇到这种「`df -h` 有空间、容器却报磁盘已满」的诡异故障时，按照下面这三步指令就能在一分钟内精准定位元凶：

```bash
# 1. 对照块容量与 inode 余量：发现 Size 仅用 42%，但 IUse% 已经顶满 100%
$ df -h /var/lib/containerd
Filesystem      Size  Used Avail Use% Mounted on
/dev/nvme0n1p2  500G  210G  290G  42% /var/lib/containerd

$ df -i /var/lib/containerd
Filesystem      Inodes    IUsed    IFree IUse% Mounted on
/dev/nvme0n1p2 32768000 32768000        0 100% /var/lib/containerd

# 2. 用 ctr 列出各快照占用的字节数与 INODES 数量（按第 3 列 inode 数倒序）
$ ctr -n k8s.io snapshots usage -b | sort -k3 -nr | head -n 5
KEY                                                                SIZE       INODES
k8s.io/9f3e21c8a04b...                                             428195840  1842100
sha256:9c8a7b6e5d4c3b2a1f0e9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e    1842319360 312040

# 3. 如需在磁盘上直接核对具体编号目录的 inode 分布，可直查 snapshots/
$ du --inodes -s /var/lib/containerd/io.containerd.snapshotter.v1.overlayfs/snapshots/* | sort -nr | head -n 3
1842100 /var/lib/containerd/io.containerd.snapshotter.v1.overlayfs/snapshots/105
312040  /var/lib/containerd/io.containerd.snapshotter.v1.overlayfs/snapshots/28
```

从上面这组输出一眼就能看出，`105` 号活跃可写层虽然只占用了 `408 MB` 磁盘空间，却独自吞掉了 `184 万` 个 `inode`。排查清楚后，千万不要直接手删 `snapshots/` 目录（否则会撕裂 `containerd` `meta.db` 元数据一致性），而应当通过 `crictl rmi --prune` 或删掉异常 Pod 让运行时安全清理；从根本上治理，则需要在 kubelet 配置 `evictionHard: nodefs.inodesFree<5%` 提前触发驱逐保护，并在初始化节点系统盘时优先选用支持动态分配 `inode` 的 XFS 文件系统，或调密 ext4 的 `-i` inode 比例。

正因为上述这四道硬边界，我们在生产环境里必须严格守住容器存储的「三分天下」格局：把可写层、`Volume` 和 `tmpfs` 各自放在最合适的位置上。

| 存储去向 | 底层存储机制 | 生命周期与共享性 | 适用场景与关键约束 |
| :--- | :--- | :--- | :--- |
| 容器可写层（`upperdir`） | OverlayFS 联合文件系统 | 与单个容器同生共死，重建即清空 | 仅放运行期极少量临时缓冲，严禁存放业务数据或大日志 |
| Volume 数据卷 | 绕过 OverlayFS，直接 `bind mount` 宿主机路径或 CSI 块/网络存储 | 独立于容器重启（`emptyDir` 随 Pod 同在；`PV` 跨 Pod 持久存在） | 数据库文件、上传附件、同 Pod 容器间共享文件，无 `copy-up` 开销 |
| `tmpfs` 内存挂载 | 纯内存虚拟文件系统（如 Kubernetes `emptyDir.medium: Memory`） | 仅存在于内存，卸载或重启即零痕迹消失 | 存放密钥凭证或极高频临时中间文件；注意全额计入 Cgroups `memory.max` 账本 |

请特别留意表格最后一行那个经常被忽略的账本关联规则：Kubernetes 里的 `emptyDir.medium: Memory` 或 `/dev/shm` 虽然绕开了磁盘和 OverlayFS，读写速度飞快，但写进去的每一兆字节都会被原原本本记在上一篇文章我们讲过的 Cgroups `memory.stat` `shmem` 账目下，直接消耗容器的 `memory.max` 配额——拿内存文件系统来写未设上限的临时缓存，分分钟就会引发组内 `OOMKilled`。

搞清楚单容器的存储去向之后，我们最后还要把视角拉回整个节点镜像缓存与分发瓶颈上。在容器集群的日常运维里，不断积累下来的只读镜像层同样受限于同一套本地磁盘容量，kubelet 为此内置了自动化的 Image GC（镜像垃圾回收）机制：当节点镜像存储分区的磁盘占用率（或 inode 占用率）突破高水位阈值（`imageGCHighThresholdPercent`，默认 `85%`）时，kubelet 会按照最近最少使用顺序自动清理那些没有被任何存活容器引用的无主镜像与层快照，直到磁盘水位降回低水位阈值（`imageGCLowThresholdPercent`，默认 `80%`）以下。

不过，对于今天动辄包含 `4 GB` 乃至十几 GB 的 CUDA 与 PyTorch 依赖的大模型推理镜像来说，本地盘清得再干净，只要新扩容一台空节点，依然逃不过另一场噩梦：传统 OCI 镜像在拉起进程前必须先把全量 `tar.gz` 下载完毕并完整解压写入本地磁盘。

之所以会卡死在这里，是因为标准的 `gzip` 压缩流不支持随机定位（Random Seek）：哪怕你的容器启动头十秒实际上只用到了里面几百兆的 Python 解释器和推理入口文件，节点也只能老老实实等待整整几个 GB 的层压缩包全部传完、校验完 `Blob Digest`、全量解压核对完 `DiffID`，才能执行 `mount -t overlay`。早在 2016 年 Harter 等人在 USENIX FAST 论文《Slacker》里就曾统计过一组极有说服力的数据：镜像拉取平均占用了容器冷启动总耗时的 `76%`，而容器真正跑起来在启动期读取的文件数据量往往只有镜像总大小的 `6.4%` 左右。

为了打破「全量下载解压才能启动」的死结，云原生社区演化出了以 eStargz（`stargz-snapshotter`）和 Nydus（RAFS）为代表的按需延迟拉取（Lazy Pulling）架构。**按需延迟拉取的本质，是把整块压缩流改造成可随机寻址的索引与分块。**

这两代主流方案在格式兼容与内核路径上各有清晰的取舍与边界：

- `eStargz`（Extended Seekable Tar.gz）主打「向后兼容传统 OCI 生态」。它依然保留 `tar.gz` 合法外壳，只是内部改按每个文件或固定分片独立做 gzip 压缩流，并在归档末尾追加了一张 JSON 格式的目录索引表（TOC，Table of Contents）以及用于标记启动期热点文件的 `.prefetch.landmark` 引导文件。节点上的 `stargz-snapshotter` 先用一次 HTTP Range 抓回末尾 TOC 与热点前置分片，在用户态通过 FUSE 虚拟出一棵完整目录树作为 OverlayFS 的 `lowerdir` 让容器秒级启动，随后在后台预取其余分块；哪怕一个完全不认识 `eStargz` 的老旧 Docker 引擎拉到了同一份镜像，也能直接当成普通 `tar.gz` 完整解压运行，毫不报错。
- `Nydus` 则更彻底地打破了 `tar` 格式本身的限制，它设计了专用的块级去重文件系统格式 RAFS（Registry Acceleration File System），将极小的元数据 `bootstrap` 与内容寻址的固定大小数据块（默认 `1 MB` 左右，支持跨镜像全局块级去重）彻底拆分。更重要的是，在现代 Nydus RAFS v6 架构里，底层放弃了早年需要频繁穿越用户态与内核态拷贝的 FUSE 守护进程，直接把镜像元数据映射到 Linux 内核原生的 EROFS（Enhanced Read-Only File System）只读文件系统布局，配合 Linux 5.19+ 内核的 `fscache` 按需缓存机制，让远程文件的每一次按需缺页读取全部停留在纯内核态高速通道里完成。

当然，按需延迟拉取绝不是毫无代价的免费午餐，在实际生产环境落地前必须看清它的三条使用边界：第一，无论是转换成 `eStargz` 还是 `Nydus` 格式，镜像层的 `Digest` 与 `mediaType` 都会发生变化，且强依赖镜像仓库服务器严格支持 HTTP `Range` 分片读取；第二，由于文件数据是运行期在容器发起 `read()` 时才跨网异步拉回来的，一旦后台预取还没完成而镜像仓库突然发生网络抖动、限流或证书过期，原本已经跑起来的业务进程会在毫无征兆的情况下突然收到 `EIO`（I/O error）或陷入严重的读长尾抖动——因此在生产环境里几乎必须搭配 P2P 分发网络（例如 Dragonfly）和本地强校验预热策略一起使用；第三，如果业务本身在启动头几秒内就要把全部权重文件（例如加载整个几十 GB 模型参数进显存）一次性顺序读满，按需小块并发请求反而可能因为额外元数据和断点请求开销略慢于一次连续大流下载。

最后再补充一个生产部署里极其隐蔽、却每年都在各大公司反复复现的经典故障：千万不要在生产环境清单里使用可变标签（如 `:latest` 或长期覆写的 `:dev`），同时还把拉取策略设成默认的 `IfNotPresent`。

试想这样一个场景：Node 1 上前两天跑过一个叫 `app:v1` 的老版本镜像，Node 2 上刚因为昨晚触发了 Image GC 把本地缓存清掉了；今天 CI 流水线把新代码重新构建并覆盖推成了同一个标签 `app:v1`，当你执行扩容时，Node 1 因为本地有旧缓存直接跳过拉取跑起老代码，而 Node 2 却重新拉到了新版本代码——同一个 Deployment 底下同时跑着两份完全不同的代码。

**只有把生产镜像锁定到不可变摘要，分层缓存与运行代码才能一致。**无论是使用唯一的构建流水号标签，还是直接在部署清单里锁定内容寻址摘要 `app@sha256:...`，都是为了让整套从源码构建、分层分发到节点 OverlayFS 挂载的不可变基础设施链条毫厘不差。

## 总结

在今天这篇文章中，我为你详细讲解了容器镜像与 `rootfs` 的底层实现机制，正式拼齐了 Linux 容器核心原语的最后一块基石。

回顾整条推演主线，我们先从 `chroot` 的权限与挂载树局限切入，通过手工 `unshare --mount` 配合 `pivot_root` 与 `umount -l` 卸载旧根的完整步骤，看清了容器独立根目录是如何安全建起来的，并牢牢钉住了「`rootfs` 只包含用户态文件目录与库、绝不包含操作系统内核」这一根本认知。

接着我们拆开了 OCI 镜像的四级对象链（`Image Index` → `Manifest` → `Config` → `Layer`）与 `Blob Digest`、`DiffID`、`ChainID` 三套哈希摘要各自的边界，用 `ctr -n k8s.io content get` 与 `snapshots mounts` 亲手追踪了一层压缩包从内容仓库校验、解压递推哈希到落地宿主机 `snapshots/<id>/fs` 目录的完整路径。

随后我们深入 OverlayFS 的 `lowerdir`、`upperdir`、`merged` 和 `workdir` 四目录架构，用 `mount -t overlay` 与 `getfattr` 实操验证了读路径逐层查找、写路径整文件 `copy-up` 复制代价、`.wh.*` `0:0` 字符设备白化遮罩、`trusted.overlay.opaque` 目录截断、`redirect_dir` 零拷贝目录改名以及 `metacopy=on` 延迟数据复制的内核行为。

最后，我们把这些底层规律转化成了可直接落地的工程纪律与治理方案——理解了跨层 `rm` 为什么瘦身无效、`COPY --chown` 和多阶段构建配合 `distroless`/`scratch` 如何实现体积与安全双赢，学会了用 `df -i` 定位海量小文件引发的 `inode` 枯竭，看清了 `eStargz` 与 `Nydus` 按需延迟拉取的收益与边界，以及有状态数据必须借由 Volume 绕开可写层并锁定不可变摘要。

到这里，容器最底层的三大内核支柱——Namespace（视图隔离）、Cgroups（资源约束与压力感知）与 `rootfs`/OverlayFS（独立文件系统与分层镜像）——已经全部串通。在下一篇文章中，我会带你把视角抬高到用户态容器运行时工程链路，看一看从 Kubernetes `kubelet` 到 `containerd`、`containerd-shim` v2 再到无状态 `runc`，这些组件究竟是如何配合发号施令、把这一套套内核原语安全稳定地组装成一个活生生的容器进程的。

## 参考资料

1. Linux Kernel Documentation. *Overlay Filesystem* (`redirect_dir`, `metacopy`, `whiteouts`): https://docs.kernel.org/filesystems/overlayfs.html
2. Linux Programmer's Manual: `pivot_root(2)`, `chroot(2)`, `mount_namespaces(7)`: https://man7.org/linux/man-pages/man2/pivot_root.2.html
3. Open Container Initiative. *OCI Image Specification (Image Index, Manifest, Config, Layer & Whiteouts)*: https://github.com/opencontainers/image-spec/blob/main/spec.md
4. containerd Documentation. *Snapshotters, Content Store & OverlayFS Snapshotter*: https://github.com/containerd/containerd/blob/main/docs/snapshotters/README.md
5. Tyler Harter et al., *Slacker: Fast Distribution with Lazy Docker Containers* (USENIX FAST '16): https://www.usenix.org/conference/fast16/technical-sessions/presentation/harter
6. containerd `stargz-snapshotter` & Dragonfly `Nydus` (RAFS / EROFS over fscache): https://github.com/containerd/stargz-snapshotter
7. Docker Official Documentation. *Multi-stage builds & BuildKit cache mounts*: https://docs.docker.com/build/building/multi-stage/
8. GoogleContainerTools & Kubernetes Documentation. *Distroless Container Images* & *Images Garbage Collection*: https://kubernetes.io/docs/concepts/architecture/garbage-collection/
