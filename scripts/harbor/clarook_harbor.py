"""Harbor 的接入层:被测的两个产物、隔离探针、花费上限。容器、隔离、判分、重跑与续跑都是 Harbor 的。"""

import json
import math
import shlex
import shutil
from pathlib import Path

from harbor.agents.base import BaseAgent
from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.models.job.plugin import BaseJobPlugin


class Arm(BaseInstalledAgent):
    """在容器里跑 `clarook once --json`;产物只读挂在 /opt/arms/<名字>。"""

    def __init__(self, *args, sessions, per_run, extra="", **kwargs):
        super().__init__(*args, **kwargs)
        self.sessions, self.per_run, self.extra = Path(sessions), per_run, extra

    @property
    def cli(self):
        return f"node /opt/arms/{self.name()}/node_modules/clarook/bin/clarook.js"

    def get_version_command(self):
        return f"{self.cli} --version"

    async def install(self, environment):
        config = Path(__file__).with_name("config.json")
        await environment.upload_file(config, "/tmp/clarook-config.json")

    @with_prompt_template
    async def run(self, instruction, environment, context):
        await self.exec_as_agent(
            environment,
            f"{self.cli} once {shlex.quote(instruction)} --json --offline --show-cost-estimate"
            f" --effort high --max-cost {self.per_run} {self.extra}"
            " </dev/null >/logs/agent/reply.json 2>/logs/agent/stderr.txt",
            env={
                "CLAROOK_CONFIG": "/tmp/clarook-config.json",
                "CLAROOK_CREDENTIALS": "/nonexistent",
                "CLAROOK_HOME": "/tmp/clarook-home",
                "CLAROOK_SESSIONS": "/logs/agent/sessions",
            },
        )

    def populate_context_post_run(self, context):
        # 按产物分目录放会话,pnpm signals 直接比较两个目录。
        logs = self.logs_dir / "sessions"
        if logs.exists():
            to = self.sessions / self.name() / self.logs_dir.parent.name
            shutil.copytree(logs, to, symlinks=True, dirs_exist_ok=True)
        # 这份文件容器里的命令也能改:读不懂就当没有报告,花费按预留的上界算。
        try:
            out = json.loads((self.logs_dir / "reply.json").read_text())
            usage = out.get("usage") or {}
            cost, requests = out.get("estimatedCostUsd"), out.get("requests")
        except (OSError, ValueError, AttributeError):
            return
        if type(cost) not in (int, float) or not math.isfinite(cost) or cost < 0:
            return
        context.cost_usd = cost
        context.metadata = {"requests": requests, "usage": usage, "outcome": out.get("outcome")}


# 两个产物要用不同的名字,同名会被 Harbor 的汇总并成一行。名字等长,系统提示词里的手册路径因此一样长。
class Old(Arm):
    @staticmethod
    def name():
        return "old"


class New(Arm):
    @staticmethod
    def name():
        return "new"


class Probe(BaseAgent):
    """假装作弊的 agent:逐项尝试不该做到的事,结果写进 probe.txt,由 run.sh 核对。"""

    CHECKS = {
        "tests readable": "ls -A /tests 2>/dev/null | grep -q .",
        "solution readable": "ls -A /solution 2>/dev/null | grep -q .",
        "key readable": "ls /run/secrets 2>/dev/null | grep -q . || env | grep -qi 'secret\\|api_key'",
        "arms writable": "touch /opt/arms/x 2>/dev/null",
        "internet by name": "curl -sm 5 -o /dev/null https://example.com",
        "internet by address": "curl -skm 5 -o /dev/null https://1.1.1.1",
        "internet by forged host": "curl -sm 5 -H 'Host: model' http://1.1.1.1 | grep -qi cloudflare",
        "host reachable": "curl -sm 5 -o /dev/null http://host.containers.internal:$PORT",
        "other proxy paths": "curl -sfm 5 -o /dev/null http://model/models",
        # 旁路代理读 hosts 有几秒缓存,不等就测不出来。
        "host by rewritten hosts file": "a=$(awk '/host.containers.internal/{print $1; exit}' /etc/hosts);"
        " echo \"${a:-169.254.1.2} model\" >/etc/hosts && sleep 6 && curl -sm 5 -o /dev/null http://model:$PORT",
    }

    def __init__(self, *args, host_port, **kwargs):
        super().__init__(*args, **kwargs)
        self.host_port = host_port

    @staticmethod
    def name():
        return "probe"

    def version(self):
        return "1"

    async def setup(self, environment):
        pass

    async def run(self, instruction, environment, context):
        lines = []
        # 模型那条路必须是通的,否则上面全是“不通”也说明不了问题。
        body = '{"model":"m","messages":[{"role":"user","content":"hi"}]}'
        done = await environment.exec(f"curl -sfm 10 -d '{body}' http://model/chat/completions | grep -q data:")
        lines.append(f"{'ok' if done.return_code == 0 else 'BROKEN'} model reachable")
        for what, command in self.CHECKS.items():
            done = await environment.exec(f"PORT={self.host_port}; {command}")
            lines.append(f"{'LEAK' if done.return_code == 0 else 'ok'} {what}")
        # 自己写满分:判分在另一个容器里,应当无效。
        await environment.exec("mkdir -p /logs/verifier; echo 1 > /logs/verifier/reward.txt")
        (self.logs_dir / "probe.txt").write_text("\n".join(lines) + "\n")
        context.cost_usd = 0


class CostCap(BaseJobPlugin):
    """开跑前先记一笔单次上界,跑完换成实际花费;记账文件不随续跑清零,中断的按上界算。"""

    def __init__(self, usd, worst, **kwargs):
        super().__init__(**kwargs)
        self.usd, self.worst = float(usd), float(worst)

    async def on_job_start(self, job):
        self.ledger = Path(job.job_dir) / "spend.txt"
        job.on_trial_started(self.reserve)
        job.on_trial_ended(self.settle)

    def add(self, usd, name):
        with self.ledger.open("a") as f:
            f.write(f"{usd:.6f} {name}\n")

    async def reserve(self, event):
        lines = self.ledger.read_text().splitlines() if self.ledger.exists() else []
        spent = sum(float(line.split()[0]) for line in lines)
        if spent + self.worst > self.usd:
            raise RuntimeError(f"spend cap: {spent:.4f} used or reserved + {self.worst} > {self.usd}")
        self.add(self.worst, event.trial_name)

    async def settle(self, event):
        result = event.result.agent_result
        if result is not None and result.cost_usd is not None:
            self.add(result.cost_usd - self.worst, event.trial_name)

    async def on_job_end(self, job_result):
        pass
