/**
 * 单用户模式。
 *
 * 这是单人部署的工具，邀请码/多用户角色是 overhead。开启时：
 *   - 注册不需要邀请码；
 *   - 第一个注册的账号即管理员（见 adminAuth.isAdmin）。
 * users/sessions/invite_codes 三张表与所有 API 形状都保留，
 * 已有部署不受影响；关掉只需显式 SINGLE_USER_MODE=0。
 *
 * 默认值：**全新安装默认开启** —— deploy/install.sh 会把
 * SINGLE_USER_MODE=1 写进新生成的 .env，.env.example 里也有。
 * 变量未设置时按**关闭**处理：已有部署的 .env 里没有这一项，
 * 不能因为一次升级就悄悄变成"无需邀请码注册 + 最早注册的人变管理员"。
 */
export function isSingleUserMode(): boolean {
  const raw = (process.env.SINGLE_USER_MODE ?? '').trim().toLowerCase();
  if (raw === '') return false;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  // '0' / 'false' / 'no' / 'off' 与其它未知值一律按关闭处理（fail closed）。
  return false;
}
