-- 144_account_phone_backfill.sql — 2026-11-29
-- 修复历史建号路径不落 phone 的数据缺口：
--   POST /accounts 的 schema/INSERT 此前都没有 phone，前端传了也被剥掉；
--   批量开通的 15 个 worker 用户名=手机号，但 account_user.phone 为 NULL。
-- 规则只覆盖“worker + 用户名为 11 位大陆手机号 + phone 仍为空”的账号；
-- 已有 phone 的不动，非 worker 不动，避免把运营/管理员用户名误当手机号。
-- DO 块先判存在再 UPDATE，重复执行第二次跳过，保持迁移幂等。
BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM account_user
     WHERE phone IS NULL
       AND role = 'worker'
       AND username ~ '^1[0-9]{10}$'
  ) THEN
    UPDATE account_user
       SET phone = username,
           updated_at = now()
     WHERE phone IS NULL
       AND role = 'worker'
       AND username ~ '^1[0-9]{10}$';
  END IF;
END $$;

COMMIT;
