import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomInt, scryptSync } from 'node:crypto';
import { hashPassword, verifyPassword } from './authService.js';
import { readMemberProfilePhotoDataUrl, saveMemberProfilePhoto } from '../photoStorage.js';

function hashInviteCode(code) {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(String(code), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}
import { resolveGymNotices, studentFitnessProgress } from './fitnessProgress.js';

function onlyDigits(value) {
  return String(value || '').replace(/\D+/g, '');
}

function httpError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

const MAX_PHOTO_DATA_URL_LEN = 2 * 1024 * 1024; // ~1.5MB em base64
const DUMMY_SCRYPT_HASH = hashPassword('dummy-anti-timing-secret-value');

const TEAM_PORTAL_ROLES = ['instructor', 'staff', 'user', 'admin'];

export class StudentPortalService {
  constructor(store, gymService) {
    this.store = store;
    this.gymService = gymService;
    this._codeCooldowns = new Map();
  }

  _sanitizeMember(row, { includePhoto = true } = {}) {
    if (!row) return null;
    const {
      portal_password_hash,
      portal_access_code,
      portal_invite_hash,
      portal_invite_expires_at,
      portal_token_version,
      notes: _notes,
      last_sync_error: _lastSyncError,
      manual_access: _manualAccess,
      controlid_user_id: _controlidUserId,
      ...safe
    } = row;
    let profilePhoto = includePhoto
      ? readMemberProfilePhotoDataUrl(this.store, safe.id, safe.profile_photo)
      : null;
    if (includePhoto && !profilePhoto && safe.id && this.store?.filePath) {
      try {
        const facePhotoPath = path.join(path.dirname(this.store.filePath), 'photos', `member_${Number(safe.id)}.jpg`);
        if (fs.existsSync(facePhotoPath)) {
          const buf = fs.readFileSync(facePhotoPath);
          if (buf.length > 0 && buf.length <= 1024 * 1024) {
            profilePhoto = `data:image/jpeg;base64,${buf.toString('base64')}`;
          }
        }
      } catch {}
    }
    return {
      ...safe,
      profile_photo: profilePhoto,
      has_portal_password: Boolean(portal_password_hash),
      using_initial_code: Boolean(portal_access_code),
    };
  }

  findMemberByIdentifier(identifier, allowedRoles = ['student']) {
    const raw = String(identifier || '').trim();
    if (!raw) return null;
    const placeholders = allowedRoles.map(() => '?').join(', ');

    if (raw.includes('@')) {
      const matches = this.store.all(
        `SELECT * FROM members WHERE access_role IN (${placeholders}) AND LOWER(TRIM(COALESCE(email, ''))) = LOWER(?)`,
        [...allowedRoles, raw],
      );
      return matches.length === 1 ? matches[0] : null;
    }

    const digits = onlyDigits(raw);
    if (digits.length < 4) {
      if (raw.length < 4) return null;
      const docMatches = this.store.all(
        `SELECT * FROM members WHERE access_role IN (${placeholders}) AND LOWER(TRIM(COALESCE(document, ''))) = LOWER(?)`,
        [...allowedRoles, raw],
      );
      return docMatches.length === 1 ? docMatches[0] : null;
    }

    const noCountry = digits.startsWith('55') && digits.length >= 12 ? digits.slice(2) : digits;
    const candidates = this.store.all(
      `SELECT * FROM members
       WHERE access_role IN (${placeholders})
         AND (
           replace(replace(replace(replace(replace(replace(COALESCE(document, ''), '.', ''), '-', ''), '/', ''), ' ', ''), '(', ''), ')', '') = ?
           OR replace(replace(replace(replace(replace(replace(replace(COALESCE(phone, ''), '.', ''), '-', ''), '/', ''), ' ', ''), '(', ''), ')', ''), '+', '') IN (?, ?, ?)
         )`,
      [...allowedRoles, digits, digits, noCountry, `55${noCountry}`],
    );
    const matches = candidates.filter((m) => {
      const docDigits = onlyDigits(m.document);
      const phoneDigits = onlyDigits(m.phone);
      const phoneNoCountry = phoneDigits.startsWith('55') && phoneDigits.length >= 12 ? phoneDigits.slice(2) : phoneDigits;
      return (
        (docDigits && docDigits === digits) ||
        (phoneDigits && (phoneDigits === digits || phoneNoCountry === noCountry))
      );
    });
    return matches.length === 1 ? matches[0] : null;
  }

  findStudentByIdentifier(identifier) {
    return this.findMemberByIdentifier(identifier, ['student']);
  }

  issueInvite(memberId, { allowedRoles = ['student', ...TEAM_PORTAL_ROLES] } = {}) {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 6; i += 1) {
      code += alphabet[randomInt(alphabet.length)];
    }
    const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
    const placeholders = allowedRoles.map(() => '?').join(', ');
    const result = this.store.run(
      `UPDATE members SET portal_invite_hash = ?, portal_invite_expires_at = ?, portal_invite_attempts = 0 WHERE id = ? AND access_role IN (${placeholders}) AND portal_password_hash IS NULL`,
      [hashInviteCode(code), expiresAt, Number(memberId), ...allowedRoles],
    );
    if (!result.changes) throw httpError('Cadastro não encontrado ou já possui senha.', 409);
    return { code, expiresAt };
  }

  authenticatePortalMember(identifier, secret, allowedRoles = ['student']) {
    const provided = String(secret || '').trim();
    if (!provided) {
      throw httpError('Informe a senha ou o código de convite.', 400);
    }

    const member = this.findMemberByIdentifier(identifier, allowedRoles);
    if (!member) {
      verifyPassword(provided, DUMMY_SCRYPT_HASH);
      throw httpError('Identificador ou credencial inválidos.', 401);
    }

    if (member.portal_password_hash) {
      if (!verifyPassword(provided, member.portal_password_hash)) {
        throw httpError('Identificador ou credencial inválidos.', 401);
      }
      return this._sanitizeMember(member);
    }

    if (
      !member.portal_invite_hash ||
      !member.portal_invite_expires_at ||
      member.portal_invite_expires_at <= Date.now()
    ) {
      verifyPassword(provided, DUMMY_SCRYPT_HASH);
      if (allowedRoles.length === 1 && allowedRoles[0] === 'student' && !member.portal_invite_hash) {
        throw httpError('Você ainda não criou sua senha. Clique em "1º acesso? Criar minha senha" abaixo.', 401);
      }
      throw httpError('Identificador ou credencial inválidos.', 401);
    }

    if (!verifyPassword(provided.toUpperCase(), member.portal_invite_hash)) {
      const attempts = Number(member.portal_invite_attempts || 0) + 1;
      if (attempts >= 5) {
        this.store.run(
          'UPDATE members SET portal_invite_hash = NULL, portal_invite_expires_at = NULL, portal_invite_attempts = 0 WHERE id = ?',
          [Number(member.id)],
        );
        throw httpError('Código bloqueado por excesso de tentativas. Peça um novo convite no WhatsApp ou na recepção.', 401);
      }
      this.store.run(
        'UPDATE members SET portal_invite_attempts = ? WHERE id = ?',
        [attempts, Number(member.id)],
      );
      throw httpError('Identificador ou credencial inválidos.', 401);
    }

    if (Number(member.portal_invite_attempts || 0) > 0) {
      this.store.run('UPDATE members SET portal_invite_attempts = 0 WHERE id = ?', [Number(member.id)]);
    }
    return this._sanitizeMember(member);
  }

  authenticateStudent(identifier, secret) {
    return this.authenticatePortalMember(identifier, secret, ['student']);
  }

  authenticateProfessor(identifier, secret) {
    return this.authenticatePortalMember(identifier, secret, TEAM_PORTAL_ROLES);
  }

  _firstAccessProfileCheck(member) {
    const docDigits = String(member?.document || '').replace(/\D/g, '');
    const phoneDigits = String(member?.phone || '').replace(/\D/g, '');
    const hasDocument = docDigits.length === 11;
    const hasPhone = phoneDigits.length >= 10;
    return { docDigits, phoneDigits, hasDocument, hasPhone };
  }

  checkStudentFirstAccess(identifier) {
    const member = this.findStudentByIdentifier(identifier);
    if (!member) {
      return {
        found: false,
        hasPassword: false,
        needsReceptionUpdate: false,
        message: 'Cadastro não encontrado. Procure a recepção para se cadastrar ou atualizar seus dados.',
      };
    }
    if (member.portal_password_hash) {
      return {
        found: true,
        hasPassword: true,
        needsReceptionUpdate: false,
        message: 'Você já possui senha cadastrada. Entre com sua senha ou peça à recepção para resetar.',
      };
    }
    const { hasDocument, hasPhone } = this._firstAccessProfileCheck(member);
    if (!hasDocument || !hasPhone) {
      return {
        found: true,
        hasPassword: false,
        needsReceptionUpdate: true,
        message: 'Seu cadastro está sem CPF ou telefone completo. Passe na recepção para atualizar seus dados e liberar o primeiro acesso.',
      };
    }
    const clean = String(identifier || '').replace(/\D/g, '');
    const matchedByCpf = clean.length === 11 && clean === String(member.document || '').replace(/\D/g, '');
    return {
      found: true,
      hasPassword: false,
      needsReceptionUpdate: false,
      verifyField: matchedByCpf ? 'phone' : 'document',
    };
  }

  completeStudentFirstAccess({ identifier, verification, password } = {}) {
    const member = this.findStudentByIdentifier(identifier);
    if (!member) {
      throw httpError('Cadastro não encontrado. Procure a recepção para se cadastrar ou atualizar seus dados.', 404);
    }
    if (member.portal_password_hash) {
      throw httpError('Você já possui senha cadastrada. Entre com sua senha ou peça à recepção para resetar.', 409);
    }
    const { docDigits, phoneDigits, hasDocument, hasPhone } = this._firstAccessProfileCheck(member);
    if (!hasDocument || !hasPhone) {
      throw httpError('Seu cadastro está sem CPF ou telefone completo. Passe na recepção para atualizar seus dados e liberar o primeiro acesso.', 400);
    }
    if (Number(member.portal_invite_attempts || 0) >= 5) {
      throw httpError('Acesso bloqueado por excesso de tentativas. Peça à recepção para resetar seu acesso.', 401);
    }

    const verifyDigits = String(verification || '').replace(/\D/g, '');
    if (verifyDigits.length < 4) {
      throw httpError('Informe os 4 últimos dígitos do telefone ou CPF para confirmar sua identidade.', 400);
    }
    const cleanId = String(identifier || '').replace(/\D/g, '');
    const matchedByCpf = cleanId.length === 11 && cleanId === docDigits;
    const expectedTarget = matchedByCpf ? phoneDigits : docDigits;
    const isMatch = verifyDigits === expectedTarget || (verifyDigits.length === 4 && verifyDigits === expectedTarget.slice(-4));
    if (!isMatch) {
      const attempts = Number(member.portal_invite_attempts || 0) + 1;
      this.store.run('UPDATE members SET portal_invite_attempts = ? WHERE id = ?', [attempts, Number(member.id)]);
      if (attempts >= 5) {
        throw httpError('Acesso bloqueado por excesso de tentativas. Peça à recepção para resetar seu acesso.', 401);
      }
      throw httpError(
        matchedByCpf
          ? 'Os 4 últimos dígitos do telefone não conferem com o cadastro.'
          : 'Os 4 últimos dígitos do CPF não conferem com o cadastro.',
        401,
      );
    }

    const pass = String(password || '');
    if (pass.length < 6) {
      throw httpError('A senha deve ter pelo menos 6 caracteres.', 400);
    }
    if (pass.length > 128) {
      throw httpError('A senha excede o limite de caracteres permitido.', 400);
    }

    this.store.run(
      `UPDATE members
       SET portal_password_hash = ?,
           portal_invite_hash = NULL,
           portal_invite_expires_at = NULL,
           portal_invite_attempts = 0,
           updated_at = datetime('now', 'localtime')
       WHERE id = ?`,
      [hashPassword(pass, { minLength: 6 }), Number(member.id)],
    );
    return this._sanitizeMember(this.store.get('SELECT * FROM members WHERE id = ?', [Number(member.id)]));
  }

  issueStudentAccessCode(memberId) {
    const row = this.store.get("SELECT * FROM members WHERE id = ? AND access_role = 'student'", [Number(memberId)]);
    if (!row) throw httpError('Aluno não encontrado.', 404);
    const code = String(randomInt(100000, 1000000));
    const hash = hashPassword(code, { minLength: 6 });
    this.store.run(
      `UPDATE members
       SET portal_password_hash = ?,
           portal_access_code = ?,
           portal_invite_hash = NULL,
           portal_invite_expires_at = NULL,
           portal_invite_attempts = 0,
           portal_token_version = COALESCE(portal_token_version, 1) + 1,
           updated_at = datetime('now', 'localtime')
       WHERE id = ? AND access_role = 'student'`,
      [hash, code, Number(memberId)],
    );
    const updated = this.store.get('SELECT * FROM members WHERE id = ?', [Number(memberId)]);
    return {
      code,
      phone: updated?.phone || '',
      firstName: String(updated?.name || 'Aluno').trim().split(/\s+/)[0],
      member: this._sanitizeMember(updated),
    };
  }

  startStudentLogin(identifier) {
    const member = this.findStudentByIdentifier(identifier);
    if (!member) {
      return {
        found: false,
        message: 'Cadastro não encontrado. Confira o CPF ou WhatsApp ou procure a recepção.',
      };
    }
    const firstName = String(member.name || 'Aluno').trim().split(/\s+/)[0];
    const phoneDigits = String(member.phone || '').replace(/\D/g, '');
    const hasPhone = phoneDigits.length >= 10;
    const phoneLast4 = hasPhone ? phoneDigits.slice(-4) : null;

    if (member.portal_password_hash && !member.portal_access_code) {
      return {
        found: true,
        mode: 'password',
        memberId: Number(member.id),
        firstName,
        hasPhone,
        phoneLast4,
      };
    }

    let code = member.portal_access_code || null;
    if (!member.portal_password_hash || !code) {
      const issued = this.issueStudentAccessCode(member.id);
      code = issued.code;
    }

    return {
      found: true,
      mode: 'code',
      memberId: Number(member.id),
      firstName,
      phone: member.phone || '',
      hasPhone,
      phoneLast4,
      code,
    };
  }

  requestStudentPasswordReset(identifier) {
    const member = this.findStudentByIdentifier(identifier);
    if (!member) {
      throw httpError('Cadastro não encontrado. Confira o CPF ou WhatsApp ou procure a recepção.', 404);
    }
    const now = Date.now();
    const lastSent = this._codeCooldowns.get(Number(member.id)) || 0;
    if (now - lastSent < 60 * 1000) {
      const waitSec = Math.ceil((60 * 1000 - (now - lastSent)) / 1000);
      throw httpError(`Aguarde ${waitSec}s antes de gerar um novo código.`, 429);
    }
    const issued = this.issueStudentAccessCode(member.id);
    this._codeCooldowns.set(Number(member.id), now);
    const phoneDigits = String(member.phone || '').replace(/\D/g, '');
    const hasPhone = phoneDigits.length >= 10;
    return {
      memberId: Number(member.id),
      firstName: issued.firstName,
      phone: member.phone || '',
      hasPhone,
      phoneLast4: hasPhone ? phoneDigits.slice(-4) : null,
      code: issued.code,
    };
  }

  resetStudentPassword(memberId) {
    const issued = this.issueStudentAccessCode(memberId);
    return {
      reset: true,
      code: issued.code,
      phone: issued.phone,
      firstName: issued.firstName,
      member: issued.member,
    };
  }

  getProfessorProfile(memberId, { includePhoto = true } = {}) {
    const placeholders = TEAM_PORTAL_ROLES.map(() => '?').join(', ');
    const row = this.store.get(
      `SELECT * FROM members WHERE id = ? AND access_role IN (${placeholders})`,
      [Number(memberId), ...TEAM_PORTAL_ROLES],
    );
    if (!row) throw httpError('Integrante da equipe não encontrado.', 404);
    const settings = this.store.getSettings();
    return {
      gymName: settings.gym_name || 'Academia Oxigênio',
      professor: this._sanitizeMember(row, { includePhoto }),
    };
  }

  getStudentProfile(memberId, { includePhoto = true } = {}) {
    const row = this.store.get(
      `SELECT m.*,
              p.name AS plan_name,
              p.duration_days AS plan_duration_days,
              p.price_cents AS plan_price_cents,
              mo.name AS modality_name
       FROM members m
       LEFT JOIN plans p ON p.id = m.plan_id
       LEFT JOIN modalities mo ON mo.id = m.modality_id
       WHERE m.id = ? AND m.access_role = 'student'`,
      [Number(memberId)],
    );
    if (!row) throw httpError('Aluno não encontrado.', 404);

    const plans = this.store.all(
      `SELECT *
       FROM plans
       WHERE active = 1
         AND price_cents > 0
         AND (COALESCE(online_available, 1) = 1 OR id = ?)
       ORDER BY duration_days ASC, price_cents ASC, name ASC`,
      [Number(row.plan_id || 0)],
    );
    const payments = this.store.all(
      `SELECT pay.*, pl.name AS plan_name
       FROM payments pay
       LEFT JOIN plans pl ON pl.id = pay.plan_id
       WHERE pay.member_id = ?
       ORDER BY pay.paid_at DESC, pay.id DESC
       LIMIT 20`,
      [Number(memberId)],
    );
    const modalities = this.store.all(
      `SELECT mo.id, mo.name
       FROM member_modalities mm
       JOIN modalities mo ON mo.id = mm.modality_id
       WHERE mm.member_id = ?
       ORDER BY mo.name ASC`,
      [Number(memberId)],
    );
    const enrollments = this.store.all(
      `SELECT ce.id, c.id AS class_id, c.name AS class_name, c.schedule, mo.name AS modality_name, i.name AS instructor_name
       FROM class_enrollments ce
       JOIN classes c ON c.id = ce.class_id
       JOIN modalities mo ON mo.id = c.modality_id
       LEFT JOIN instructors i ON i.id = c.instructor_id
       WHERE ce.member_id = ?
       ORDER BY c.name ASC`,
      [Number(memberId)],
    );
    const classes = this.store.all(
      `SELECT c.id, c.name, c.modality_id, mod.name AS modality_name, c.schedule, c.capacity,
              COALESCE(c.allow_new_enrollments, 1) AS allow_new_enrollments,
              COALESCE(c.online_enrollment_mode, 'auto') AS online_enrollment_mode,
              (SELECT COUNT(*) FROM class_enrollments ce WHERE ce.class_id = c.id) AS enrolled_count
       FROM classes c
       LEFT JOIN modalities mod ON mod.id = c.modality_id
       WHERE c.active = 1
       ORDER BY c.name ASC`,
    );
    const workouts = this.gymService.listWorkoutsByMember(memberId, { activeOnly: true });
    const settings = this.store.getSettings();
    const gymName = settings.gym_name || 'Academia Oxigênio';
    const planEnrollment = this.store.get(
      `SELECT e.*, p.name AS plan_name
       FROM plan_enrollments e
       LEFT JOIN plans p ON p.id = e.plan_id
       WHERE e.member_id = ?`,
      [Number(memberId)],
    ) || null;
    const openDebtsCents = Number(
      this.store.get(
        "SELECT COALESCE(SUM(amount_cents - paid_cents), 0) AS total FROM member_debts WHERE member_id = ? AND status = 'open'",
        [Number(memberId)],
      )?.total || 0,
    );
    const nextCharge = this.store.get(
      'SELECT id, due, amount FROM membership_charges WHERE member_id = ? AND payment_id IS NULL ORDER BY due ASC, id ASC LIMIT 1',
      [Number(memberId)],
    ) || null;
    const recentCheckins = this.store.all(
      `SELECT id, event_code, event_label, occurred_at
       FROM access_logs
       WHERE member_id = ? AND event_code IN (7, 11, 12)
       ORDER BY id DESC
       LIMIT 10`,
      [Number(memberId)],
    );

    return {
      gymName,
      mpPublicKey: settings.mp_public_key || '',
      pixRecipientKey: settings.pix_recipient_key || '',
      pixRecipientName: settings.pix_recipient_name || '',
      member: {
        ...this._sanitizeMember(row, { includePhoto }),
        valid_until: planEnrollment?.ends_on || row.valid_until || null,
        plan_starts_on: planEnrollment?.starts_on || null,
        open_debt_cents: openDebtsCents,
        next_charge: nextCharge,
      },
      plans,
      payments,
      modalities,
      enrollments,
      classes,
      workouts,
      recentCheckins,
      notices: resolveGymNotices(settings),
      fitness: studentFitnessProgress(this.store, Number(memberId)),
    };
  }

  updateExerciseLoad(memberId, exerciseId, loadKg) {
    const ex = this.store.get(
      `SELECT e.id, e.workout_id
       FROM workout_exercises e
       JOIN workouts w ON w.id = e.workout_id
       WHERE e.id = ? AND w.member_id = ? AND w.active = 1`,
      [Number(exerciseId), Number(memberId)],
    );
    if (!ex) throw httpError('Exercício não encontrado no seu treino.', 404);
    const cleaned = loadKg == null ? null : String(loadKg).trim().slice(0, 32) || null;
    this.store.run('UPDATE workout_exercises SET load_kg = ? WHERE id = ?', [cleaned, ex.id]);
    return { id: ex.id, workout_id: ex.workout_id, load_kg: cleaned };
  }

  updateContactInfo(memberId, { phone, email, emergency_contact } = {}) {
    const member = this.store.get("SELECT * FROM members WHERE id = ? AND access_role = 'student'", [Number(memberId)]);
    if (!member) throw httpError('Aluno não encontrado.', 404);
    const nextPhone = phone !== undefined ? (String(phone || '').trim().slice(0, 30) || null) : member.phone;
    const nextEmail = email !== undefined ? (String(email || '').trim().slice(0, 120) || null) : member.email;
    const nextEmergency = emergency_contact !== undefined ? (String(emergency_contact || '').trim().slice(0, 120) || null) : member.emergency_contact;
    this.store.run(
      "UPDATE members SET phone = ?, email = ?, emergency_contact = ?, updated_at = datetime('now', 'localtime') WHERE id = ?",
      [nextPhone, nextEmail, nextEmergency, member.id],
    );
    return this._sanitizeMember(this.store.get('SELECT * FROM members WHERE id = ?', [member.id]));
  }

  /**
   * Atualiza APENAS a foto de perfil do portal do aluno (`members.profile_photo`).
   * Nunca altera a foto biométrica / FaceID da catraca (`controlid_user_id` / `face_registered`).
   */
  updateProfilePhoto(memberId, profilePhotoDataUrl) {
    const member = this.store.get("SELECT id FROM members WHERE id = ? AND access_role = 'student'", [Number(memberId)]);
    if (!member) throw httpError('Aluno não encontrado.', 404);

    if (!profilePhotoDataUrl) {
      saveMemberProfilePhoto(this.store, Number(memberId), null);
      this.store.run(
        "UPDATE members SET profile_photo = NULL, updated_at = datetime('now', 'localtime') WHERE id = ?",
        [Number(memberId)],
      );
      return { profile_photo: null };
    }

    const dataUrl = String(profilePhotoDataUrl).trim();
    if (!/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(dataUrl)) {
      throw httpError('Formato de imagem inválido. Use JPG, PNG ou WebP.', 400);
    }
    if (dataUrl.length > MAX_PHOTO_DATA_URL_LEN) {
      throw httpError('A imagem é muito grande. Reduza ou escolha uma foto menor (máx. 1,5 MB).', 413);
    }

    const storedRef = saveMemberProfilePhoto(this.store, Number(memberId), dataUrl) || dataUrl;
    this.store.run(
      "UPDATE members SET profile_photo = ?, updated_at = datetime('now', 'localtime') WHERE id = ?",
      [storedRef, Number(memberId)],
    );
    return { profile_photo: dataUrl };
  }

  updatePortalPassword(memberId, { current_password = '', new_password, force = false, allowedRoles = ['student'] } = {}) {
    const placeholders = allowedRoles.map(() => '?').join(', ');
    const member = this.store.get(
      `SELECT id, portal_password_hash, portal_access_code FROM members WHERE id = ? AND access_role IN (${placeholders})`,
      [Number(memberId), ...allowedRoles],
    );
    if (!member) throw httpError('Cadastro não encontrado.', 404);

    const requiresCurrentPassword = !force && Boolean(member.portal_password_hash) && !member.portal_access_code;
    if (requiresCurrentPassword && !verifyPassword(current_password, member.portal_password_hash)) {
      throw httpError('A senha atual está incorreta.', 401);
    }

    const minLength = allowedRoles.length === 1 && allowedRoles[0] === 'student' ? 6 : 8;
    const hash = hashPassword(new_password, { minLength });
    this.store.run(
      "UPDATE members SET portal_password_hash = ?, portal_access_code = NULL, portal_invite_hash = NULL, portal_invite_expires_at = NULL, portal_invite_attempts = 0, portal_token_version = COALESCE(portal_token_version, 1) + 1, updated_at = datetime('now', 'localtime') WHERE id = ?",
      [hash, Number(memberId)],
    );
    return { ok: true, has_portal_password: true, using_initial_code: false };
  }

  updateProfessorPassword(memberId, payload = {}) {
    return this.updatePortalPassword(memberId, { ...payload, allowedRoles: TEAM_PORTAL_ROLES });
  }
}
