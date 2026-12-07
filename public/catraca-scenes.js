// Motor de cenários animados em Canvas 2D para a Tela da Catraca (Academia Oxigênio).
(function () {
  const canvas = document.getElementById('themeSceneCanvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const prefersReduced = () => window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  let width = 0;
  let height = 0;
  let dpr = 1;
  let rafId = null;
  let lastTs = 0;
  let sceneName = 'default';
  let accessState = 'idle';
  let particles = [];
  let rockets = [];
  let burstParticles = [];
  let stars = [];
  let bats = [];
  let rocketCooldown = 0;

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    width = window.innerWidth || 1280;
    height = window.innerHeight || 720;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function rand(min, max) {
    return min + Math.random() * (max - min);
  }

  function initParticlesForScene(name) {
    particles = [];
    rockets = [];
    stars = [];
    bats = [];
    rocketCooldown = 0.25;

    if (name === 'natal') {
      for (let i = 0; i < 68; i += 1) {
        const layer = i % 3;
        particles.push({
          x: rand(0, width),
          y: rand(0, height),
          r: layer === 0 ? rand(1.4, 2.5) : (layer === 1 ? rand(2.5, 4.2) : rand(4.2, 6.4)),
          vy: layer === 0 ? rand(18, 32) : (layer === 1 ? rand(34, 54) : rand(56, 80)),
          vx: rand(-12, 18),
          phase: rand(0, Math.PI * 2),
          alpha: layer === 0 ? rand(0.35, 0.55) : (layer === 1 ? rand(0.55, 0.78) : rand(0.75, 0.95)),
          warm: Math.random() < 0.16,
        });
      }
      for (let i = 0; i < 24; i += 1) {
        stars.push({
          x: rand(0, width),
          y: rand(0, height * 0.48),
          r: rand(1.1, 2.4),
          phase: rand(0, Math.PI * 2),
          speed: rand(1.5, 3.2),
        });
      }
    } else if (name === 'fireworks') {
      for (let i = 0; i < 36; i += 1) {
        stars.push({
          x: rand(0, width),
          y: rand(0, height * 0.65),
          r: rand(1.0, 2.2),
          phase: rand(0, Math.PI * 2),
          speed: rand(1.4, 3.4),
        });
      }
    } else if (name === 'carnaval') {
      const colors = ['#f472b6', '#c084fc', '#38bdf8', '#facc15', '#34d399', '#fb7185'];
      for (let i = 0; i < 56; i += 1) {
        particles.push({
          x: rand(0, width),
          y: rand(0, height),
          w: rand(6, 12),
          h: rand(4, 7),
          vy: rand(36, 78),
          vx: rand(-24, 24),
          rot: rand(0, Math.PI * 2),
          vrot: rand(-3.5, 3.5),
          color: colors[i % colors.length],
          alpha: rand(0.55, 0.9),
        });
      }
    } else if (name === 'goiania_ipe') {
      const colors = ['#facc15', '#fbbf24', '#fde047', '#f59e0b', '#f472b6'];
      for (let i = 0; i < 42; i += 1) {
        particles.push({
          x: rand(0, width),
          y: rand(0, height),
          size: rand(5.5, 11),
          vy: rand(24, 52),
          vx: rand(14, 40),
          rot: rand(0, Math.PI * 2),
          vrot: rand(-1.8, 1.8),
          phase: rand(0, Math.PI * 2),
          color: colors[i % colors.length],
          alpha: rand(0.55, 0.9),
        });
      }
    } else if (name === 'sao_joao') {
      const colors = ['#fb923c', '#facc15', '#ef4444', '#fde68a'];
      for (let i = 0; i < 54; i += 1) {
        particles.push({
          x: rand(0, width),
          y: rand(0, height),
          r: rand(1.8, 4.4),
          vy: -rand(38, 92),
          vx: rand(-22, 22),
          phase: rand(0, Math.PI * 2),
          color: colors[i % colors.length],
          alpha: rand(0.45, 0.92),
        });
      }
    } else if (name === 'halloween') {
      for (let i = 0; i < 7; i += 1) {
        bats.push({
          x: rand(-80, width + 80),
          y: rand(height * 0.08, height * 0.44),
          vx: (i % 2 === 0 ? 1 : -1) * rand(46, 86),
          scale: rand(0.65, 1.25),
          phase: rand(0, Math.PI * 2),
          wingSpeed: rand(7, 11),
        });
      }
      for (let i = 0; i < 28; i += 1) {
        particles.push({
          x: rand(0, width),
          y: rand(0, height),
          r: rand(2, 5),
          vy: -rand(14, 34),
          vx: rand(-10, 10),
          phase: rand(0, Math.PI * 2),
          color: i % 2 === 0 ? '#a855f7' : '#f97316',
          alpha: rand(0.3, 0.72),
        });
      }
    } else if (name === 'petals') {
      const colors = ['#f472b6', '#fb7185', '#fbcfe8', '#ec4899'];
      for (let i = 0; i < 40; i += 1) {
        particles.push({
          x: rand(0, width),
          y: rand(0, height),
          rx: rand(5, 9.5),
          ry: rand(2.8, 5.2),
          vy: rand(22, 48),
          vx: rand(-18, 26),
          rot: rand(0, Math.PI * 2),
          vrot: rand(-2.2, 2.2),
          phase: rand(0, Math.PI * 2),
          color: colors[i % colors.length],
          alpha: rand(0.45, 0.85),
        });
      }
    } else if (name === 'hearts') {
      const colors = ['#fb7185', '#f43f5e', '#f472b6', '#fda4af'];
      for (let i = 0; i < 32; i += 1) {
        particles.push({
          x: rand(0, width),
          y: rand(0, height),
          size: rand(7, 15),
          vy: -rand(24, 52),
          vx: rand(-14, 14),
          phase: rand(0, Math.PI * 2),
          color: colors[i % colors.length],
          alpha: rand(0.35, 0.78),
        });
      }
    } else if (name === 'brasil') {
      for (let i = 0; i < 34; i += 1) {
        stars.push({
          x: rand(0, width),
          y: rand(0, height * 0.75),
          r: rand(1.4, 3.0),
          phase: rand(0, Math.PI * 2),
          speed: rand(1.6, 3.4),
          color: i % 3 === 0 ? '#facc15' : (i % 3 === 1 ? '#4ade80' : '#ffffff'),
        });
      }
    } else if (name === 'fe_luz' || name === 'sereno') {
      const palette = name === 'fe_luz'
        ? ['#fde047', '#93c5fd', '#ffffff']
        : ['#cbd5e1', '#fde68a', '#94a3b8'];
      for (let i = 0; i < 38; i += 1) {
        particles.push({
          x: rand(0, width),
          y: rand(0, height),
          r: rand(1.6, 4.2),
          vy: -rand(12, 28),
          vx: rand(-8, 8),
          phase: rand(0, Math.PI * 2),
          color: palette[i % palette.length],
          alpha: rand(0.28, 0.75),
        });
      }
    }
  }

  function spawnFireworkExplosion(x, y, count = 26) {
    const palettes = [
      ['#fde68a', '#f59e0b', '#ffffff'],
      ['#38bdf8', '#e0f2fe', '#fde047'],
      ['#f472b6', '#fbcfe8', '#facc15'],
    ];
    const pal = palettes[Math.floor(Math.random() * palettes.length)];
    for (let i = 0; i < count; i += 1) {
      const ang = (Math.PI * 2 * i) / count + rand(-0.12, 0.12);
      const speed = rand(55, 165);
      burstParticles.push({
        x,
        y,
        vx: Math.cos(ang) * speed,
        vy: Math.sin(ang) * speed,
        gravity: 95,
        r: rand(1.8, 3.6),
        life: 0,
        maxLife: rand(0.85, 1.45),
        color: pal[i % pal.length],
        shape: 'spark',
      });
    }
  }

  function drawIpeFlower(x, y, size, rot, color, alpha) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rot);
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    for (let p = 0; p < 5; p += 1) {
      ctx.rotate((Math.PI * 2) / 5);
      ctx.beginPath();
      ctx.ellipse(0, -size * 0.52, size * 0.32, size * 0.48, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = 'rgba(255,255,255,0.7)';
    ctx.beginPath();
    ctx.arc(0, 0, size * 0.18, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function drawHeart(x, y, size, color, alpha) {
    ctx.save();
    ctx.translate(x, y);
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    const s = size * 0.5;
    ctx.beginPath();
    ctx.moveTo(0, s * 0.7);
    ctx.bezierCurveTo(-s * 1.4, -s * 0.2, -s * 0.9, -s * 1.35, 0, -s * 0.55);
    ctx.bezierCurveTo(s * 0.9, -s * 1.35, s * 1.4, -s * 0.2, 0, s * 0.7);
    ctx.fill();
    ctx.restore();
  }

  function drawBat(b, t) {
    const flap = Math.sin(t * b.wingSpeed + b.phase) * 9;
    ctx.save();
    ctx.translate(b.x, b.y);
    ctx.scale(b.scale * (b.vx < 0 ? -1 : 1), b.scale);
    ctx.fillStyle = 'rgba(24, 16, 42, 0.78)';
    ctx.strokeStyle = 'rgba(192, 132, 252, 0.35)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.quadraticCurveTo(-12, -12 + flap, -26, -2 + flap * 0.8);
    ctx.quadraticCurveTo(-14, 6, -6, 4);
    ctx.lineTo(0, 8);
    ctx.lineTo(6, 4);
    ctx.quadraticCurveTo(14, 6, 26, -2 + flap * 0.8);
    ctx.quadraticCurveTo(12, -12 + flap, 0, 0);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  function triggerBurst(scene = sceneName) {
    if (prefersReduced() || document.hidden || accessState === 'denied' || accessState === 'error') return;
    if (!scene || scene === 'default') return;
    const cx = width * 0.5;
    const cy = height * 0.26;
    if (scene === 'fireworks') {
      spawnFireworkExplosion(width * 0.32, height * 0.24, 24);
      spawnFireworkExplosion(width * 0.68, height * 0.22, 24);
      return;
    }
    const paletteMap = {
      natal: ['#ffffff', '#fde047', '#ef4444', '#22c55e'],
      carnaval: ['#d946ef', '#38bdf8', '#facc15', '#34d399', '#fb7185'],
      goiania_ipe: ['#facc15', '#fbbf24', '#10b981', '#fde047'],
      sao_joao: ['#f97316', '#facc15', '#ef4444', '#38bdf8'],
      halloween: ['#a855f7', '#f97316', '#fde047'],
      petals: ['#ec4899', '#fb7185', '#fbcfe8'],
      hearts: ['#f43f5e', '#fb7185', '#f472b6'],
      brasil: ['#22c55e', '#facc15', '#3b82f6'],
      fe_luz: ['#fde047', '#60a5fa', '#ffffff'],
      sereno: ['#cbd5e1', '#fde68a', '#ffffff'],
    };
    const pal = paletteMap[scene] || ['#ff9d42', '#fde68a', '#ffffff'];
    for (let i = 0; i < 28; i += 1) {
      const ang = rand(-Math.PI, 0);
      const speed = rand(90, 240);
      burstParticles.push({
        x: cx + rand(-width * 0.16, width * 0.16),
        y: cy + rand(-30, 30),
        vx: Math.cos(ang) * speed,
        vy: Math.sin(ang) * speed - 35,
        gravity: 220,
        r: rand(3, 6.5),
        life: 0,
        maxLife: rand(0.9, 1.55),
        color: pal[i % pal.length],
        shape: scene === 'hearts' ? 'heart' : (scene === 'goiania_ipe' ? 'ipe' : 'spark'),
        rot: rand(0, Math.PI * 2),
      });
    }
  }

  function step(ts) {
    if (document.hidden || prefersReduced()) {
      rafId = null;
      return;
    }
    const dt = Math.min(0.05, lastTs ? (ts - lastTs) / 1000 : 0.016);
    lastTs = ts;
    const t = ts / 1000;

    ctx.clearRect(0, 0, width, height);

    // Em acesso negado/erro, atenua os efeitos festivos para manter foco total no vermelho de alerta.
    const stateOpacity = (accessState === 'denied' || accessState === 'error')
      ? 0.14
      : (accessState === 'allowed' ? 0.65 : 1);

    ctx.save();
    ctx.globalAlpha = stateOpacity;

    if (sceneName === 'natal') {
      for (const s of stars) {
        const tw = 0.35 + 0.65 * Math.abs(Math.sin(t * s.speed + s.phase));
        ctx.fillStyle = `rgba(254, 240, 138, ${tw * 0.72})`;
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
        ctx.fill();
      }
      for (const p of particles) {
        p.y += p.vy * dt;
        p.x += (p.vx + Math.sin(t * 1.2 + p.phase) * 18) * dt;
        if (p.y > height + 10) { p.y = -10; p.x = rand(0, width); }
        if (p.x > width + 10) p.x = -10;
        if (p.x < -10) p.x = width + 10;
        ctx.fillStyle = p.warm
          ? `rgba(254, 240, 138, ${p.alpha})`
          : `rgba(255, 255, 255, ${p.alpha})`;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
    } else if (sceneName === 'fireworks') {
      for (const s of stars) {
        const tw = 0.25 + 0.75 * Math.abs(Math.sin(t * s.speed + s.phase));
        ctx.fillStyle = `rgba(254, 243, 199, ${tw * 0.6})`;
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
        ctx.fill();
      }
      if (accessState === 'idle') {
        rocketCooldown -= dt;
        if (rocketCooldown <= 0 && rockets.length < 3) {
          rocketCooldown = rand(1.1, 2.3);
          rockets.push({
            x: rand(width * 0.14, width * 0.86),
            y: height + 10,
            vx: rand(-25, 25),
            vy: -rand(340, 470),
            targetY: rand(height * 0.14, height * 0.42),
            color: Math.random() < 0.5 ? '#fde047' : '#38bdf8',
          });
        }
      }
      for (let i = rockets.length - 1; i >= 0; i -= 1) {
        const rk = rockets[i];
        rk.x += rk.vx * dt;
        rk.y += rk.vy * dt;
        ctx.strokeStyle = rk.color;
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.moveTo(rk.x, rk.y);
        ctx.lineTo(rk.x - rk.vx * 0.06, rk.y - rk.vy * 0.06);
        ctx.stroke();
        if (rk.y <= rk.targetY) {
          spawnFireworkExplosion(rk.x, rk.y, 24);
          rockets.splice(i, 1);
        }
      }
    } else if (sceneName === 'carnaval') {
      // Holofotes suaves girando no topo
      const beams = [
        { ox: width * 0.18, color: 'rgba(217, 70, 239, 0.13)', ang: 0.35 + Math.sin(t * 0.65) * 0.28 },
        { ox: width * 0.82, color: 'rgba(56, 189, 248, 0.13)', ang: -0.35 + Math.cos(t * 0.58) * 0.28 },
      ];
      for (const b of beams) {
        ctx.save();
        ctx.translate(b.ox, -20);
        ctx.rotate(b.ang);
        const grad = ctx.createLinearGradient(0, 0, 0, height * 0.9);
        grad.addColorStop(0, b.color);
        grad.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.moveTo(-24, 0);
        ctx.lineTo(24, 0);
        ctx.lineTo(width * 0.22, height * 0.9);
        ctx.lineTo(-width * 0.22, height * 0.9);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }
      for (const p of particles) {
        p.y += p.vy * dt;
        p.x += (p.vx + Math.sin(t * 2 + p.rot) * 20) * dt;
        p.rot += p.vrot * dt;
        if (p.y > height + 16) { p.y = -16; p.x = rand(0, width); }
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.fillStyle = p.color;
        ctx.globalAlpha = p.alpha * stateOpacity;
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
        ctx.restore();
      }
    } else if (sceneName === 'goiania_ipe') {
      for (const p of particles) {
        p.y += p.vy * dt;
        p.x += (p.vx + Math.sin(t * 1.4 + p.phase) * 16) * dt;
        p.rot += p.vrot * dt;
        if (p.y > height + 18 || p.x > width + 18) {
          p.y = rand(-40, -10);
          p.x = rand(-width * 0.15, width * 0.95);
        }
        drawIpeFlower(p.x, p.y, p.size, p.rot, p.color, p.alpha * stateOpacity);
      }
    } else if (sceneName === 'sao_joao') {
      // Brilho quente de fogueira na base
      const glow = ctx.createRadialGradient(width * 0.5, height * 1.05, 10, width * 0.5, height * 1.05, height * 0.45);
      glow.addColorStop(0, `rgba(249, 115, 22, ${0.24 + Math.sin(t * 4) * 0.04})`);
      glow.addColorStop(1, 'rgba(249, 115, 22, 0)');
      ctx.fillStyle = glow;
      ctx.fillRect(0, height * 0.55, width, height * 0.45);
      for (const p of particles) {
        p.y += p.vy * dt;
        p.x += (p.vx + Math.sin(t * 2.4 + p.phase) * 22) * dt;
        if (p.y < -10) { p.y = height + rand(0, 30); p.x = rand(width * 0.08, width * 0.92); }
        ctx.fillStyle = p.color;
        ctx.globalAlpha = p.alpha * stateOpacity;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
    } else if (sceneName === 'halloween') {
      // Névoa roxa ondulando na base
      const mist = ctx.createLinearGradient(0, height * 0.65, 0, height);
      mist.addColorStop(0, 'rgba(126, 34, 206, 0)');
      mist.addColorStop(1, `rgba(126, 34, 206, ${0.24 + Math.sin(t * 1.2) * 0.05})`);
      ctx.fillStyle = mist;
      ctx.fillRect(0, height * 0.65, width, height * 0.35);
      for (const b of bats) {
        b.x += b.vx * dt;
        b.y += Math.sin(t * 2 + b.phase) * 24 * dt;
        if (b.vx > 0 && b.x > width + 60) { b.x = -60; b.y = rand(height * 0.08, height * 0.42); }
        if (b.vx < 0 && b.x < -60) { b.x = width + 60; b.y = rand(height * 0.08, height * 0.42); }
        drawBat(b, t);
      }
      for (const p of particles) {
        p.y += p.vy * dt;
        p.x += Math.sin(t + p.phase) * 14 * dt;
        if (p.y < -10) { p.y = height + 10; p.x = rand(0, width); }
        ctx.fillStyle = p.color;
        ctx.globalAlpha = p.alpha * stateOpacity;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
    } else if (sceneName === 'petals') {
      for (const p of particles) {
        p.y += p.vy * dt;
        p.x += (p.vx + Math.sin(t * 1.5 + p.phase) * 20) * dt;
        p.rot += p.vrot * dt;
        if (p.y > height + 16) { p.y = -16; p.x = rand(0, width); }
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.fillStyle = p.color;
        ctx.globalAlpha = p.alpha * stateOpacity;
        ctx.beginPath();
        ctx.ellipse(0, 0, p.rx, p.ry, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    } else if (sceneName === 'hearts') {
      for (const p of particles) {
        p.y += p.vy * dt;
        p.x += (p.vx + Math.sin(t * 1.6 + p.phase) * 18) * dt;
        if (p.y < -20) { p.y = height + 20; p.x = rand(0, width); }
        drawHeart(p.x, p.y, p.size, p.color, p.alpha * stateOpacity);
      }
    } else if (sceneName === 'brasil') {
      // Faixas suaves verde e amarela ondulando
      ctx.save();
      ctx.globalAlpha = 0.12 * stateOpacity;
      ctx.strokeStyle = '#22c55e';
      ctx.lineWidth = 48;
      ctx.beginPath();
      for (let x = -40; x <= width + 40; x += 40) {
        const y = height * 0.25 + Math.sin(x * 0.004 + t * 0.9) * 32;
        if (x === -40) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.strokeStyle = '#facc15';
      ctx.lineWidth = 28;
      ctx.beginPath();
      for (let x = -40; x <= width + 40; x += 40) {
        const y = height * 0.29 + Math.sin(x * 0.004 + t * 0.9 + 0.6) * 32;
        if (x === -40) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.restore();
      for (const s of stars) {
        const tw = 0.3 + 0.7 * Math.abs(Math.sin(t * s.speed + s.phase));
        ctx.fillStyle = s.color;
        ctx.globalAlpha = tw * 0.7 * stateOpacity;
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
        ctx.fill();
      }
    } else if (sceneName === 'fe_luz' || sceneName === 'sereno') {
      if (sceneName === 'fe_luz') {
        for (let r = 0; r < 3; r += 1) {
          const rx = width * (0.22 + r * 0.28);
          const alpha = (0.06 + Math.sin(t * 0.7 + r) * 0.025) * stateOpacity;
          const grad = ctx.createLinearGradient(rx, 0, rx + 120, height * 0.85);
          grad.addColorStop(0, `rgba(253, 224, 71, ${alpha})`);
          grad.addColorStop(1, 'rgba(59, 130, 246, 0)');
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.moveTo(rx - 40, 0);
          ctx.lineTo(rx + 40, 0);
          ctx.lineTo(rx + 180, height * 0.85);
          ctx.lineTo(rx + 60, height * 0.85);
          ctx.closePath();
          ctx.fill();
        }
      }
      for (const p of particles) {
        p.y += p.vy * dt;
        p.x += Math.sin(t + p.phase) * 10 * dt;
        if (p.y < -12) { p.y = height + 12; p.x = rand(0, width); }
        ctx.fillStyle = p.color;
        ctx.globalAlpha = p.alpha * stateOpacity;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    ctx.restore();

    // Partículas de celebração (fogos + burst ao liberar)
    for (let i = burstParticles.length - 1; i >= 0; i -= 1) {
      const bp = burstParticles[i];
      bp.life += dt;
      if (bp.life >= bp.maxLife) {
        burstParticles.splice(i, 1);
        continue;
      }
      bp.vy += bp.gravity * dt;
      bp.x += bp.vx * dt;
      bp.y += bp.vy * dt;
      const a = Math.max(0, 1 - bp.life / bp.maxLife);
      if (bp.shape === 'heart') {
        drawHeart(bp.x, bp.y, bp.r * 2.1, bp.color, a);
      } else if (bp.shape === 'ipe') {
        drawIpeFlower(bp.x, bp.y, bp.r * 1.4, (bp.rot || 0) + bp.life * 3, bp.color, a);
      } else {
        ctx.fillStyle = bp.color;
        ctx.globalAlpha = a;
        ctx.beginPath();
        ctx.arc(bp.x, bp.y, bp.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;

    rafId = requestAnimationFrame(step);
  }

  function ensureRunning() {
    if (prefersReduced() || document.hidden) return;
    if (sceneName === 'default' && burstParticles.length === 0) {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      ctx.clearRect(0, 0, width, height);
      return;
    }
    if (rafId === null) {
      lastTs = 0;
      rafId = requestAnimationFrame(step);
    }
  }

  resize();
  window.addEventListener('resize', resize, { passive: true });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    } else if (!document.hidden) {
      ensureRunning();
    }
  });

  window.TurnstileSceneEngine = {
    setScene(nextScene) {
      const normalized = String(nextScene || 'default');
      if (normalized === sceneName && (particles.length || stars.length || bats.length || normalized === 'default')) {
        ensureRunning();
        return;
      }
      sceneName = normalized;
      canvas.dataset.scene = normalized;
      initParticlesForScene(normalized);
      ensureRunning();
    },
    setAccessState(nextState) {
      accessState = String(nextState || 'idle');
      if (accessState === 'denied' || accessState === 'error') {
        burstParticles = [];
      }
    },
    triggerBurst(overrideScene) {
      triggerBurst(overrideScene || sceneName);
      ensureRunning();
    },
  };
})();
