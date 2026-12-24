---
description: "无状态的 A2UI 协议库：品牌化 id、RFC 6901 指针引擎、纯表达式求值器，以及带补丁归约的界面编译器。"
kind: "package-library"
---

# dsh-util-a2ui-protocol

[English](README.md) | 中文

## Summary

共享的 A2UI 词汇表：品牌化 id、内置函数与组件目录、RFC 6901 JSON Pointer 引擎、纯表达式求值器，以及同时接受嵌套树或扁平邻接表并把更新归约为下一修订版的界面编译器。每个导出都是无状态函数、常量或类型，因此重复安装的副本仍可互换。

## Table of Contents

- [编译界面](#compile-a-surface)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="compile-a-surface"></a>
## 编译界面

`compileA2UISurface(input, options)` 按已注册目录与配置的上限校验一份作者提交的界面，返回编译后的界面或按被拒绝属性逐条返回的问题。`applyA2UISurfaceUpdate(surface, update, options)` 用同样的校验把一次局部变更——替换树或扁平列表、数据模型指针补丁、替换数据模型——归约为下一修订版。两者都是纯函数：持久日志、投影与传输由调用方拥有。

`applyA2UIDataPatches` 是两条路径共用的指针归约器：每个补丁写入或移除一个值，拒绝越出文档或跨越标量的指针，并在任一补丁失败时保持输入不变。`evaluateA2UIExpression` 在调用深度受限、仅允许内置纯函数的条件下针对数据模型求值动态值。

组件声明的每个指针都按绝对 RFC 6901 指针校验，只有嵌套在 `List` 内部的组件例外：在那里 `./field` 与 `.` 寻址该组件渲染的那一项，而命名 `__proto__`、`constructor` 或 `prototype` 的段在两种形式下都被拒绝。

-----

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **目录只在编译期生效** —— 编译器按传入的目录检查组件类型，从不拉取目录，因此晚注册目录的消费方必须重新编译。
- **指针只寻址普通 JSON** —— 补丁不能寻址数组空洞或非 JSON 值；归约器会拒绝整批补丁而不是部分应用。


<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
