"""Structured output of an investigation."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

Category = Literal["bad_commit", "bad_config", "slow_query", "memory_leak", "crashed_service", "unknown"]
Action = Literal["code_fix", "rollback", "config_fix", "query_or_index", "restart",
                 "code_fix_and_restart", "escalate"]


class Evidence(BaseModel):
    source: Literal["metrics", "traces", "logs", "commits", "config", "containers", "code"]
    finding: str = Field(description="One concrete observation, with numbers/ids where possible.")


class Hypothesis(BaseModel):
    cause: str
    status: Literal["supported", "ruled_out", "uncertain"]
    evidence_for: list[str]
    evidence_against: list[str]


class Diagnosis(BaseModel):
    summary: str = Field(description="Two or three sentences: what broke, why, and what caused it.")
    symptom: str = Field(description="What users experience, e.g. 'checkout fails 100%'.")
    affected_services: list[str]
    root_cause_service: str
    category: Category
    culprit_commit: str | None = Field(description="Short sha of the commit that caused it, or null if not a change.")
    culprit_detail: str = Field(description="The exact file/line, config key or resource at fault.")
    started_at: str | None = Field(description="When errors started, as seen in the data.")
    hypotheses: list[Hypothesis]
    evidence: list[Evidence]
    confidence: float = Field(description="0.0 to 1.0: probability the root cause is correct.")
    recommended_action: Action
    escalate: bool = Field(description="True if confidence is too low to act and a human should take over.")
