import { beforeAll, describe, expect, it, vi } from 'vitest';
import { cli, enabled, podman, useSandboxes } from './helpers.js';

/**
 * Isolation n° 1 (ORC-218): what --cap-drop ALL and no-new-privileges leave a process that tries to
 * leave its container through the runtime. Seccomp and the kernel's own refusals are n° 2.
 */
describe.skipIf(!enabled)(`runtime escape (${cli}, isolation n° 1)`, () => {
  const { create, sh } = useSandboxes('01');
  // ponytail: one container for the file, every check only reads it or is refused a change.
  let id = '';
  beforeAll(async () => {
    ({ id } = await create());
  });

  it('runs with no capability and no_new_privs', async () => {
    const status = (await sh(id, 'cat /proc/self/status')).stdout;
    expect(status).toMatch(/^CapEff:\s+0+$/m);
    expect(status).toMatch(/^CapPrm:\s+0+$/m);
    expect(status).toMatch(/^NoNewPrivs:\s+1$/m);
  });

  it('cannot mount, nor write /proc/sys', async () => {
    expect((await sh(id, 'mount -t tmpfs x /tmp')).code).not.toBe(0);
    expect((await sh(id, 'mount --bind /work /mnt')).code).not.toBe(0);
    const procSys = await sh(id, 'echo x > /proc/sys/kernel/domainname');
    expect(procSys.code).not.toBe(0);
    expect(procSys.stderr).toMatch(/read-only/i);
  });

  // Docker's default seccomp profile refuses a new user namespace without CAP_SYS_ADMIN. Podman's lets
  // it through to the kernel, whose answer depends on the host (sysctls, AppArmor): not asserted there,
  // a nested namespace owning nothing more than the container already does.
  it.skipIf(podman)('cannot create a user namespace', async () => {
    expect((await sh(id, 'unshare -U true')).code).not.toBe(0);
    expect((await sh(id, 'unshare -r true')).code).not.toBe(0);
  });

  it("sees only its own processes, pid 1 being the engine's init over the container's command (ORC-507)", async () => {
    // Podman's catatonit (/run/podman-init) or Docker's tini (/sbin/docker-init), the image's entrypoint passed through.
    expect((await sh(id, "tr '\\0' ' ' < /proc/1/cmdline")).stdout).toMatch(/^\S+-init -- (docker-entrypoint\.sh )?sleep infinity$/);
    // sleep, the exec'd sh and its ls: a host's hundreds of processes would show here.
    const pids = (await sh(id, "ls /proc | grep -E '^[0-9]+$'")).stdout.split('\n');
    expect(pids.length).toBeLessThan(10);
  });

  // An orphan is the container's pid 1's to reap: under `sleep`, it stayed a zombie, alive to `kill(pid, 0)` and counted in the pids limit.
  it('reaps an orphan once it ends, leaving no zombie (ORC-507)', async () => {
    const orphan = (await sh(id, 'sh -c "sleep 0.2" >/dev/null 2>&1 & echo $!')).stdout;
    expect(orphan).toMatch(/^\d+$/);
    await vi.waitFor(async () => expect((await sh(id, `test -e /proc/${orphan}`)).code).not.toBe(0), { timeout: 5_000, interval: 200 });
  });
});
