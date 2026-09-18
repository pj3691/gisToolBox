"""示例工具：数据清洗（Python 运行时，由 uv 提供解释器）

后端会把 sdk/python 目录挂到 PYTHONPATH 上，所以直接 import dtool_sdk 即可。
如果工具要被复制到别处单独运行，可以用 DTOOL_SDK_PY 环境变量拿到 SDK 目录：

    import os, sys
    sys.path.insert(0, os.environ["DTOOL_SDK_PY"])
"""

from __future__ import annotations

import json
import os
import random
import sys
import time
from datetime import datetime, timezone

if os.environ.get("DTOOL_SDK_PY") and os.environ["DTOOL_SDK_PY"] not in sys.path:
    sys.path.insert(0, os.environ["DTOOL_SDK_PY"])

from dtool_sdk import run_main  # noqa: E402


def build_records(count: int = 50) -> list:
    return [
        {"id": i, "name": f"  记录 {i}  ", "value": random.randint(0, 100)}
        for i in range(1, count + 1)
    ]


def apply_rule(rule: str, records: list) -> list:
    if rule == "trim":
        for record in records:
            record["name"] = record["name"].strip()
        return records
    if rule == "dedupe":
        seen = set()
        unique = []
        for record in records:
            key = record["name"]
            if key in seen:
                continue
            seen.add(key)
            unique.append(record)
        return unique
    if rule == "normalize":
        for record in records:
            record["value"] = round(record["value"] / 100, 2)
        return records
    raise ValueError(f"未知规则：{rule}")


def work(ctx) -> None:
    params = ctx.params
    source = params["source"]
    rules = params.get("rules") or ["trim"]
    output_name = params.get("outputName") or "cleaned.json"
    dry_run = bool(params.get("dryRun", True))

    ctx.log(f"数据源：{source}")
    ctx.log(f"清洗规则：{', '.join(rules)}")
    ctx.stage("读取数据", message="模拟读取 50 条记录")

    records = build_records()
    time.sleep(0.2)

    total = len(rules)
    for index, rule in enumerate(rules, start=1):
        # current/total 由后端换算百分比，前端进度条会自动走
        ctx.step(index, total, stage=f"规则：{rule}", message=f"应用第 {index}/{total} 条规则")
        records = apply_rule(rule, records)
        time.sleep(0.25)

    payload = {
        "source": source,
        "rules": rules,
        "recordCount": len(records),
        "records": records,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
    }

    if dry_run:
        ctx.warn("dryRun=true，只返回预览，不写产物文件")
        ctx.result({**payload, "records": records[:3], "dryRun": True})
    else:
        # 写文件 + 自动登记为产物；再写 result.json 作为结构化结果
        ctx.write_artifact(output_name, json.dumps(payload, ensure_ascii=False, indent=2))
        ctx.write_result({**payload, "records": records[:3], "dryRun": False})

    ctx.progress(100, "完成")


if __name__ == "__main__":
    run_main(work)
