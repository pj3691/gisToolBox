"""DTool Hub 工具 SDK（Python）

用法（工具脚本 main.py）：

    from dtool_sdk import run_main

    def work(ctx):
        ctx.log("开始处理")
        for i, name in enumerate(["a", "b", "c"], start=1):
            ctx.step(i, 3, stage="清洗", message=f"处理 {name}")
            ...
        ctx.write_result({"ok": True})

    if __name__ == "__main__":
        run_main(work)

后端会把 sdk/python 挂到 PYTHONPATH 上，所以工具里可以直接 ``import dtool_sdk``；
也可以用 ``DTOOL_SDK_PY`` 环境变量拿到本目录的绝对路径自行加入 sys.path。

协议定义见 schema/tool-protocol.schema.json：每行一个 JSON 对象，必须带 type 字段。
"""

from __future__ import annotations

import json
import os
import pathlib
import sys
import traceback
from typing import Any, Callable, Optional

__all__ = [
    "ToolContext",
    "create_context",
    "load_params",
    "run_main",
    "parse_params_arg",
]


def parse_params_arg(argv: Optional[list] = None) -> Optional[str]:
    """从命令行解析 --params <file>"""
    argv = list(sys.argv[1:] if argv is None else argv)
    for index, arg in enumerate(argv):
        if arg == "--params" and index + 1 < len(argv):
            return argv[index + 1]
        if isinstance(arg, str) and arg.startswith("--params="):
            return arg[len("--params=") :]
    return None


def resolve_params_file(argv: Optional[list] = None) -> Optional[str]:
    from_arg = parse_params_arg(argv)
    if from_arg:
        return from_arg
    env = os.environ.get("DTOOL_PARAMS_FILE")
    if env:
        return env
    local = pathlib.Path("params.json")
    return str(local.resolve()) if local.exists() else None


def load_params(argv: Optional[list] = None) -> dict:
    """参数文件优先级：命令行 > DTOOL_PARAMS_FILE > 当前目录 params.json"""
    path = resolve_params_file(argv)
    if not path or not pathlib.Path(path).exists():
        return {}
    raw = pathlib.Path(path).read_text(encoding="utf-8").strip()
    return json.loads(raw) if raw else {}


def _clamp_percent(value: Any) -> Optional[float]:
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    return max(0.0, min(100.0, num))


class ToolContext:
    """把进度/日志/结果/产物按协议写到 stdout 的上下文对象"""

    def __init__(
        self,
        params: Optional[dict] = None,
        task_id: Optional[str] = None,
        task_dir: Optional[str] = None,
        output_dir: Optional[str] = None,
        argv: Optional[list] = None,
    ) -> None:
        self.task_id = task_id or os.environ.get("DTOOL_TASK_ID")
        self.tool_id = os.environ.get("DTOOL_TOOL_ID")
        self.task_dir = pathlib.Path(task_dir or os.environ.get("DTOOL_TASK_DIR") or os.getcwd())
        self.output_dir = pathlib.Path(
            output_dir or os.environ.get("DTOOL_OUTPUT_DIR") or (self.task_dir / "output")
        )
        self.params = load_params(argv) if params is None else params
        self.output_dir.mkdir(parents=True, exist_ok=True)

    # ------------------------------------------------------------------ 协议输出

    def emit(self, payload: dict) -> None:
        """直接发一条协议消息（一般不用手写，下面都有封装）"""
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, default=str) + "\n")
        sys.stdout.flush()

    def progress(
        self,
        percent: Optional[float] = None,
        stage: Optional[str] = None,
        message: Optional[str] = None,
        current: Optional[float] = None,
        total: Optional[float] = None,
    ) -> "ToolContext":
        """上报进度。percent 与 current/total 给一个即可（后者由后端换算百分比）"""
        payload: dict = {"type": "progress"}
        clamped = _clamp_percent(percent)
        if clamped is not None:
            payload["percent"] = clamped
        if current is not None:
            payload["current"] = current
        if total is not None:
            payload["total"] = total
        if stage is not None:
            payload["stage"] = stage
        if message is not None:
            payload["message"] = message
        self.emit(payload)
        return self

    def stage(self, name: str, message: Optional[str] = None) -> "ToolContext":
        return self.progress(stage=name, message=message)

    def step(self, current: float, total: float, stage: Optional[str] = None, message: Optional[str] = None) -> "ToolContext":
        """第 current 步 / 共 total 步"""
        return self.progress(current=current, total=total, stage=stage, message=message)

    def log(self, message: Any, level: str = "info") -> "ToolContext":
        self.emit({"type": "log", "level": level, "message": str(message)})
        return self

    def warn(self, message: Any) -> "ToolContext":
        return self.log(message, "warn")

    def error(self, message: Any) -> "ToolContext":
        return self.log(message, "error")

    def result(self, data: Any) -> "ToolContext":
        """结构化结果：会原样返回给前端"""
        self.emit({"type": "result", "data": data})
        return self

    def artifact(self, file_path: Any, name: Optional[str] = None, mime: Optional[str] = None) -> "ToolContext":
        """登记产物文件（相对路径按产物目录解析）"""
        payload = {"type": "artifact", "path": str(file_path)}
        if name:
            payload["name"] = name
        if mime:
            payload["mime"] = mime
        self.emit(payload)
        return self

    def fail(self, message: Any, code: str = "TOOL_ERROR", detail: Optional[str] = None) -> "ToolContext":
        """主动上报业务错误，前端能拿到更准确的原因"""
        payload = {"type": "error", "code": code, "message": str(message)}
        if detail:
            payload["detail"] = detail
        self.emit(payload)
        return self

    def done(self) -> "ToolContext":
        self.emit({"type": "done"})
        return self

    # ------------------------------------------------------------------ 文件辅助

    def path_of(self, *parts: str) -> pathlib.Path:
        return self.output_dir.joinpath(*parts)

    def write_artifact(self, name: str, content: Any, encoding: str = "utf-8") -> pathlib.Path:
        """写文件到产物目录并自动登记为产物"""
        file = self.path_of(name)
        file.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(content, (bytes, bytearray)):
            file.write_bytes(content)
        else:
            file.write_text(content, encoding=encoding)
        self.artifact(file)
        return file

    def write_result(self, data: Any) -> pathlib.Path:
        """写 output/result.json 并上报结果（后端优先读这个文件）"""
        file = self.path_of("result.json")
        file.write_text(json.dumps(data, ensure_ascii=False, indent=2, default=str), encoding="utf-8")
        self.result(data)
        return file


def create_context(params: Optional[dict] = None) -> ToolContext:
    return ToolContext(params=params)


def run_main(fn: Callable[[ToolContext], Any], params: Optional[dict] = None) -> None:
    """推荐入口：自动建上下文、捕异常、上报错误并设置退出码"""
    ctx = create_context(params)
    try:
        code = fn(ctx)
        ctx.done()
        sys.exit(0 if code in (None, 0) else int(code))
    except SystemExit:
        raise
    except BaseException as exc:  # noqa: BLE001 - 工具里的任何异常都要变成协议错误而不是脏栈
        ctx.fail(str(exc), getattr(exc, "code", "TOOL_ERROR"), traceback.format_exc())
        sys.exit(1)
