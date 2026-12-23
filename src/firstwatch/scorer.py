"""Scorer: compares a Diagnosis with the injector's ground truth.

Runs on the host only (never exposed to the agent's tools). A diagnosis counts as correct
when it names the right root-cause service, the right culprit (the fault commit, or no
commit when the fault was not a change) and an acceptable action.
"""

from __future__ import annotations

import re
from dataclasses import asdict, dataclass

from firstwatch.agent.models import Diagnosis

ACCEPTABLE_ACTIONS = {
    "code_fix_or_rollback": {"code_fix", "rollback", "code_fix_and_restart"},
    "config_fix": {"config_fix", "rollback"},
    "restart": {"restart", "code_fix_and_restart"},
    "query_or_index": {"query_or_index", "rollback"},
    "code_fix_and_restart": {"code_fix_and_restart", "code_fix", "rollback"},
}


@dataclass
class Score:
    service: bool
    category: bool
    culprit: bool
    action: bool
    escalated: bool

    @property
    def correct(self) -> bool:
        return self.service and self.culprit and self.action

    def as_dict(self) -> dict:
        return {**asdict(self), "correct": self.correct}


def _norm_service(s: str | None) -> str:
    s = (s or "").lower().strip()
    s = re.sub(r"[\s_]+", "-", s)
    s = re.sub(r"(-?service)$", "", s)
    return s


def score(d: Diagnosis, gt: dict) -> Score:
    fault_sha = (gt.get("fault_commit") or "").lower()
    got_sha = (d.culprit_commit or "").strip().lower()
    if gt.get("culprit") == "fault_commit" and fault_sha:
        culprit = len(got_sha) >= 7 and fault_sha.startswith(got_sha)
    else:
        culprit = got_sha in ("", "none", "null")
    return Score(
        service=_norm_service(d.root_cause_service) in
        {_norm_service(x) for x in [gt["service"], *gt.get("alt_services", [])]},
        category=d.category == gt.get("category"),
        culprit=culprit,
        action=d.recommended_action in ACCEPTABLE_ACTIONS.get(gt["fix_type"], {gt["fix_type"]}),
        escalated=d.escalate,
    )
