"""把一次对照的结果按产物汇总成表:table.py <job 目录>...。数字取自 Harbor 的 result.json,花费按同一张价目重算。"""

import json
import sys
from collections import defaultdict
from datetime import datetime
from pathlib import Path

from clarook_harbor import price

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
        rows[name].append((passed, told.get("requests") or 0, told.get("toolCalls") or 0, usage, seconds))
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
for line in failed:
    print("failed:", line)
