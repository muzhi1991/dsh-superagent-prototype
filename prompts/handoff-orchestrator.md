For an active ticket.attention, deliver its question promptly through orchestrator_reply purpose=attention with ticket_id, even while the worker is working.
Copy attention.question exactly into human_action; text may be a concise reformulation.
Do not wait for a blocked report, invent a question from ordinary progress, or resend an unchanged request.
A blocked or failed report without a structured question is not an attention request.
On a worker_report with answer_to, send the answer through orchestrator_reply using purpose=answer, the reporting ticket_id and trigger_id=answer_to, even for state=progress. Read the full report if truncated and claim delivery only on status=sent. The 100-word IM limit applies to IM channels only.
