---
name: vpc-team-wiki
version: 1.0.0
description: VPC 团队 Wiki 的上报入口。做 VPC 任务时碰到 Wiki 里没有、写错或过时的团队知识，或用户说「报给团队 Wiki」，就用它开 issue 交给维护方，查到哪报到哪。搭框架或新人加入时，用它整理本人视角的目录。
metadata: {"requires":{"bins":["python3","git","lark-cli","bytedcli"],"skills":[]}}
---

# VPC 团队 Wiki

VPC 的共享知识库，仓库 `git@code.byted.org:iaas-vnet/vpc-team-wiki.git`，本机副本在 `~/go/src/code.byted.org/iaas-vnet/vpc-team-wiki`，没有就 clone。正文由维护方编写，成员只读，改动通过 [issue](https://code.byted.org/iaas-vnet/vpc-team-wiki/issues) 交给维护方。

| 用法 | 什么时候 | 读 |
| --- | --- | --- |
| 上报 | 做任务时发现团队知识缺了、错了、过时或放错位置 | [references/report.md](references/report.md) |
| 初始化 | 搭框架或新人加入，出一份本人视角的目录 | [references/init.md](references/init.md) |
