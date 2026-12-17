-- PR B: Mac helper identity & lease fencing (target_device_id routing + per-lease claim_id).
ALTER TABLE helper_jobs
  ADD COLUMN target_device_id uuid,
  ADD COLUMN claim_id uuid,
  ADD CONSTRAINT helper_jobs_target_device_fk
    FOREIGN KEY (target_device_id, tenant_id) REFERENCES helper_devices (id, tenant_id);
