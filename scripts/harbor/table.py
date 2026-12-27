"""把一次对照的结果按产物汇总成表:table.py <job 目录>...。数字取自 Harbor 的 result.json,花费按同一张价目重算。

合计看不出差别是不是噪声(同一产物同一题重跑,请求数能差一倍),所以表后再按题配对给 95% 区间:
每题先对重复取平均,再对各题的差做单样本 t 区间(配对与先平均照 arXiv 2411.00640;题少,用 t 分布不用正态)。
"""

import json
import math
import sys
from collections import defaultdict
from datetime import datetime
from pathlib import Path
from statistics import mean

from scipy.stats import ttest_1samp

from clarook_harbor import price


def interval(diffs):
    """各题差值的均值与 95% 区间;题数不够或各题的差完全相同时没有区间。"""
    if len(diffs) < 2 or max(diffs) - min(diffs) < 1e-12:
        return None
    return tuple(ttest_1samp(diffs, 0).confidence_interval())


def compare(rows):
    """按题配对比较两个产物;只算两边都有结果的题。"""
    base, new = sorted(rows, key=lambda name: name == "new")
    by_task = {name: defaultdict(list) for name in rows}
    for name, trials in rows.items():
        for trial in trials:
            by_task[name][trial[5]].append(trial)
    tasks = sorted(set(by_task[base]) & set(by_task[new]))
    if not tasks:
        return
    print(f"{new} against {base}, paired by task ({len(tasks)} tasks), 95% interval:")
    measures = {
        "requests": lambda t: t[1],
        "output": lambda t: t[3]["outputTokens"],
        "USD": lambda t: price(t[3]),
    }
    for label, read in measures.items():
        # 没跑起来的一次没有用量,取不了对数:这一题不进这一项。
        logs = []
        for task in tasks:
            values = [[read(t) for t in by_task[name][task]] for name in (new, base)]
            if all(v > 0 for side in values for v in side):
                logs.append(mean(map(math.log, values[0])) - mean(map(math.log, values[1])))
        if not logs:
            print(f"  {label:9} no task has usage on both sides")
            continue
        span = interval(logs)
        if span is None:
            print(f"  {label:9} {math.exp(mean(logs)):.2f}x  no interval: one task, or every task alike")
            continue
        low, high = map(math.exp, span)
        verdict = "no measurable difference" if low <= 1 <= high else "differs"
        used = "" if len(logs) == len(tasks) else f" ({len(logs)} tasks with usage)"
        print(f"  {label:9} {math.exp(mean(logs)):.2f}x ({low:.2f}-{high:.2f})  {verdict}{used}")
    diffs = [mean(t[0] for t in by_task[new][k]) - mean(t[0] for t in by_task[base][k]) for k in tasks]
    span = interval(diffs)
    if span is None:
        print(f"  {'passed':9} {mean(diffs):+.0%}  no interval: one task, or every task alike")
    else:
        verdict = "no measurable difference" if span[0] <= 0 <= span[1] else "differs"
        print(f"  {'passed':9} {mean(diffs):+.0%} ({span[0]:+.0%} to {span[1]:+.0%})  {verdict}")


rows, failed = defaultdict(list), []
for job in sys.argv[1:]:
    for file in sorted(Path(job).glob("*/result.json")):
        trial = json.loads(file.read_text())
        agent = trial.get("agent_result") or {}
        told = agent.get("metadata") or {}
        usage = {k: (told.get("usage") or {}).get(k) or 0 for k in ("inputTokens", "cacheReadTokens", "outputTokens")}
        spent = trial.get("agent_execution") or {}
        seconds = 0
        if spent.get("started_at") and spent.get("finished_at"):
            start, end = (datetime.fromisoformat(spent[k].replace("Z", "+00:00")) for k in ("started_at", "finished_at"))
            seconds = (end - start).total_seconds()
        passed = ((trial.get("verifier_result") or {}).get("rewards") or {}).get("reward") == 1
        name = trial["agent_info"]["name"]
        rows[name].append((passed, told.get("requests") or 0, told.get("toolCalls") or 0, usage, seconds, trial["task_name"]))
        if not passed:
            why = (trial.get("exception_info") or {}).get("exception_type")
            failed.append(f"{name} {trial['task_name']}" + (f" ({why})" if why else ""))
print("arm   passed  requests  tools     input    cached   output     USD  seconds")
for name, trials in sorted(rows.items()):
    total = {k: sum(t[3][k] for t in trials) for k in trials[0][3]}
    print(
        f"{name:4}  {sum(t[0] for t in trials):>3}/{len(trials):<3} {sum(t[1] for t in trials):>7} {sum(t[2] for t in trials):>6}"
        f" {total['inputTokens']:>10} {total['cacheReadTokens']:>9} {total['outputTokens']:>8} {price(total):>7.4f} {sum(t[4] for t in trials):>8.0f}"
    )
if len(rows) == 2:
    compare(rows)
for line in failed:
    print("failed:", line)
