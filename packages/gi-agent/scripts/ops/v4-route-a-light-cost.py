#!/usr/bin/env python3
# Copyright (C) 2026 Piovium Labs
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Read a stopped Route A pair, including partial arms. Python 3.9+, standard library only.

Reads only budget/ledger.json, inputs/manifest.json, history/event-NNNNN.json and
producer sidecars under gN/{proposal,me,singles}. No provider, assets, engine or
ledger client; no locks, discovery of other runs, prompts, game data or writes
unless --out names a new JSON file outside both arms.
"""
import argparse
from collections import Counter
from decimal import Decimal, ROUND_HALF_UP
import json
from pathlib import Path
import re
import stat
import sys


ARMS = ('v3-me-mental', 'v4-me-mental')
PRICE = {'inputCnyPerMillionTokens': 2, 'cachedInputCnyPerMillionTokens': 0.04,
         'outputCnyPerMillionTokens': 8}
COUNT_KEYS = ('callsReserved', 'callsSettled', 'callsFailed', 'callsDiscarded', 'callsRetried',
              'callsModelMismatch', 'callsModelUnverifiable', 'usageMissing', 'tokensSettled', 'tokensUpperBound')
OPERATORS = {'crossover': 'v3-crossover/1', 'metaInsight': 'v3-meta-insight/1',
             'insightMapping': 'v3-insight-mapping/1'}
MILLION = 1_000_000


def ratio(n, d):
    return {'numerator': n, 'denominator': d, 'value': n / d if n is not None and d else None}


def nat(x):
    return type(x) is int and x >= 0


def number(x):
    return type(x) in (int, float) and Decimal(str(x)).is_finite() and x >= 0


def rounded(x):
    return int(x.to_integral_value(rounding=ROUND_HALF_UP))


def micro(x):
    return rounded(Decimal(str(x)) * MILLION)


def charge(p, c, hit, rates):
    ordinary, cached, output = (Decimal(str(rates[k])) for k in PRICE)
    return rounded((p - hit) * ordinary + hit * cached + c * output)


def protected(path):
    return any(p.lower().startswith(('.env', 'h_v4')) for p in path.parts)


def redirected(path):
    # Include junctions/other Windows reparse points even on pre-3.12 Python.
    try:
        s = path.lstat()
    except FileNotFoundError:
        return False
    return stat.S_ISLNK(s.st_mode) or bool(getattr(s, 'st_file_attributes', 0) & 0x400)


def safe_argument(path):
    if protected(path) or '..' in path.parts or any(redirected(p) for p in [*reversed(path.parents), path]):
        raise ValueError('refusing protected, parent-traversing or redirected path: ' + str(path))
    return path.resolve()


def object_at(path):
    if redirected(path) or not path.is_file():
        raise ValueError('missing or not a regular file')
    data = json.loads(path.read_text(encoding='utf-8-sig'))
    if not isinstance(data, dict):
        raise ValueError('expected JSON object')
    return data


def ledger_summary(data):
    t, config, entries = data['totals'], data['config'], data['open']
    if (data['version'] != 1 or not isinstance(t, dict) or not isinstance(config, dict)
            or not isinstance(entries, list) or not all(nat(t.get(k)) for k in COUNT_KEYS)
            or not all(number(t.get(k)) for k in ('cnySpent', 'cnyUpperBound'))):
        raise ValueError('unsupported/incomplete budget ledger')
    oc = []
    open_games = 0
    for e in entries:
        if e['kind'] == 'games' and nat(e.get('count')):
            open_games += e['count']
        elif e['kind'] == 'call' and nat(e.get('tokens')) and number(e.get('cny')):
            oc.append({k: e.get(k) for k in ('id', 'attempt', 'model', 'tokens', 'cny', 'inputTokensUpperBound', 'maxOutputTokens')})
        else:
            raise ValueError('invalid open reservation')
    counted = t['callsSettled'] + t['callsFailed'] + t['callsDiscarded'] + len(oc)
    known = t['callsSettled'] - t['callsModelMismatch'] - t['callsModelUnverifiable'] - t['usageMissing']
    consistent = (counted == t['callsReserved'] and known >= 0 and t['callsRetried'] <= counted)
    open_cny = sum(micro(e['cny']) for e in oc)
    committed = micro(t['cnySpent']) + micro(t['cnyUpperBound']) + open_cny
    return {'totals': t, 'openCalls': oc, 'openGameCount': open_games,
            'openTokens': sum(e['tokens'] for e in oc), 'openCny': open_cny / MILLION,
            'committedTokens': t['tokensSettled'] + t['tokensUpperBound'] + sum(e['tokens'] for e in oc),
            'committedCny': committed / MILLION, 'headroomTo10Cny': (10 * MILLION - committed) / MILLION,
            'within10Cny': committed <= 10 * MILLION, 'configuredMaxCny': config.get('maxCny'),
            'configuredPricing': config.get('pricing'), 'allowedModels': config.get('allowedModels'),
            'matchesLightPricingAndCap': (config.get('maxCny') == 10 and config.get('allowedModels') == ['deepseek-flash']
                                          and config.get('pricing', {}).get('deepseek-flash') == PRICE),
            'knownUsageSettlementsExcludingDiscards': known,
            'closedConservativeCallsAtLeast': t['callsFailed'] + t['usageMissing'] + t['callsModelMismatch'] + t['callsModelUnverifiable'],
            'closedConservativeCallsAtMost': t['callsFailed'] + t['usageMissing'] + t['callsModelMismatch'] + t['callsModelUnverifiable'] + t['callsDiscarded'],
            'recentOnlyNotAdditionalCharges': [{k: e.get(k) for k in ('kind', 'reservationId', 'at', 'model', 'tokens', 'cny')}
                                                for e in data.get('recent', []) if isinstance(e, dict)],
            'reservedMinusClosedAndOpen': t['callsReserved'] - counted,
            'callCountsConsistent': consistent, 'updatedAt': data.get('updatedAt')}


def usage_record(record, price):
    u = record.get('usage')
    u = u if isinstance(u, dict) else {}
    def token(*fields):
        # tokenCountOf floors nonnegative finite values; flag non-integers below.
        return next((int(u[k]) for k in fields if number(u.get(k))), None)
    p, c = token('prompt_tokens', 'input_tokens'), token('completion_tokens', 'output_tokens')
    h, m = token('prompt_cache_hit_tokens'), token('prompt_cache_miss_tokens')
    details = u.get('prompt_tokens_details')
    cached = details.get('cached_tokens') if isinstance(details, dict) else None
    flags = []
    if cached is not None and not nat(cached):
        flags.append('invalid-cached_tokens')
    cached = int(cached) if number(cached) else None
    if nat(cached) and p is not None and cached > p:
        flags.append('cached_tokens-exceeds-prompt')
    for name in ('prompt_tokens', 'input_tokens', 'completion_tokens', 'output_tokens', 'prompt_cache_hit_tokens', 'prompt_cache_miss_tokens', 'total_tokens'):
        if name in u and not nat(u[name]):
            flags.append('invalid-' + name)
    if p is not None and c is not None and 'total_tokens' in u and u['total_tokens'] != p + c:
        flags.append('inconsistent-total_tokens')
    if p is not None and h is not None and m is not None and h + m == p:
        split = 'hit+miss'
        if nat(cached) and h != cached:
            flags.append('conflicting-cache-details')
    else:
        if h is not None and m is not None and p is not None:
            flags.append('inconsistent-hit+miss')
        split = 'prompt_tokens_details' if p is not None and nat(cached) and cached <= p else None
        h = cached if split else None
        m = p - h if split else None
    complete = None not in (p, c)
    return {'usageStatus': 'complete' if complete else 'partial' if p is not None or c is not None else 'missing',
            'promptTokens': p, 'completionTokens': c, 'cacheHit': h, 'cacheMiss': m, 'cacheSource': split,
            'usageIssues': flags, 'registeredMicroCny': charge(p, c, h or 0, PRICE) if complete else None,
            'ledgerTariffMicroCny': charge(p, c, h or 0, price) if complete and price is not None else None}


# These are *messages*, not field names. A valid reply frequently quotes phaseClass,
# `next` or a full stage contract in its normal route_compare follow-up.
STAGE = re.compile(r'V4 requires a full-cycle intent mesh|every general-layer intent must declare `phaseClass`|'
                   r'the general mesh (?:has no `(?:opening|convert|close)` intent|declares no `next` out-edge|has no cross-stage out-edge)|'
                   r'no `(?:convert|close)` intent can become active after round 1|a non-close intent needs a declared exit in V4 mode', re.I)
SCHEMA = re.compile(r'\b(?:schema|expected|must be|must contain|missing|required|unknown (?:field|key)|unrecognized)\b|'
                    r'\b(?:rules|intents|opening|phases|fallback|context|predictions|version|handPolicy|onDefeatChooseActive|ruleVerdicts)[.\[:]', re.I)
FAILURES = {'provider-refusal', 'empty-response', 'truncation', 'json-parse', 'command-protocol', 'structure-schema',
            'stage-gate', 'route-order', 'check-other', 'lint', 'closing-check', 'internal-error', 'sandbox-refusal',
            'operator-static-check', 'strict-response'}


def check_text(value):
    if isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False) if isinstance(value, (list, dict)) else ''


def classify(row):
    """Only classify issue text behind an actual rejection; never scan a normal follow-up prompt."""
    events = row.get('responseEvents')
    tags = {e for e in events if isinstance(e, str)} if isinstance(events, list) else set()
    feedback = check_text(row.get('feedback')).strip()
    if feedback.startswith('(protocol error auto-salvaged:'):
        feedback = feedback.partition('\n\n')[2]
    check = row.get('check')
    valid = row.get('valid')
    explicit = valid if isinstance(valid, bool) else check.get('ok') if isinstance(check, dict) else check if isinstance(check, bool) else None
    vf = check_text(row.get('validationFeedback'))
    rejection = explicit is False or bool(re.match(r'(?:strict (?:draft|patch|final) candidate invalid|(?:draft|final) (?:failed validation|passed validation but)|(?:patch|switch_route|route_compare|route_audit) rejected)', feedback, re.I))
    text = (feedback + '\n' + vf + '\n' + (check_text(check.get('issues')) if isinstance(check, dict) else '')) if rejection else ''
    if row.get('finishReason') == 'length':
        tags.add('length')
    if rejection:
        tags.add('validationFeedback')
        if STAGE.search(text) or re.search(r'\bstage[-_ ]gate\b', vf, re.I):
            tags.add('stage-gate')
        # Stage-gate messages are not generic schema failures. Other issue lines may co-occur.
        if any(SCHEMA.search(line) for line in text.splitlines() if not STAGE.search(line)):
            tags.add('structure-schema')
    if explicit is False and re.search(r'json[_ ]parse[_ ]failure|invalid json|not (?:valid|legal) json|unexpected (?:token|end of json)', vf, re.I):
        tags.add('json_parse_failure')
    if 'provider_refusal' in tags or row.get('finishReason') in ('safety', 'refusal', 'content_filter'):
        primary = 'provider-refusal'
    elif 'empty_response' in tags and row.get('command') is None:
        primary = 'empty-response'
    elif 'length' in tags and ('json_parse_failure' in tags or row.get('command') is None):
        primary = 'truncation'
    elif 'json_parse_failure' in tags:
        primary = 'json-parse'
    elif 'command_protocol_error' in tags or feedback.startswith('Protocol error:'):
        primary = 'command-protocol'
    elif 'command_exception' in tags or feedback.startswith('Internal command error:'):
        primary = 'internal-error'
    elif re.match(r'(The first-stage route comparison has not|route_compare (already accepted|refused)|Module request not served|request_modules is disabled)', feedback):
        primary = 'route-order'
    elif 'stage-gate' in tags:
        primary = 'stage-gate'
    elif 'failed the closing check' in feedback[:100]:
        primary = 'closing-check'
    elif 'passed validation but the static lint gate' in feedback[:100]:
        primary = 'lint'
    elif 'structure-schema' in tags:
        primary = 'structure-schema'
    elif rejection:
        primary = 'check-other'
    elif feedback.startswith(('invalid strict response', 'Invalid or incomplete stage command')):
        primary = 'strict-response'
    elif row.get('command') == 'sandbox' and ('no extra request was granted' in feedback or feedback.startswith('sandbox is not available')):
        primary = 'sandbox-refusal'
    elif explicit is True or re.match(r'(?:\(final passed validation\)|draft passed validation|patch merged|switch_route grafted|route_(compare|audit) accepted)', feedback):
        primary = 'accepted'
    elif row.get('command') in ('request_modules', 'sandbox'):
        primary = 'tool-turn'
    else:
        primary = 'unknown'
    return primary, sorted(tags)


def operator_class(row, followed, success, failure):
    # parseJsonObject in v3-population-operators: first optional JSON fence, then JSON.parse.
    raw = row.get('raw')
    tags = ['length'] if row.get('finishReason') == 'length' else []
    if not isinstance(raw, str):
        return 'unknown', tags
    fence = re.search(r'```(?:json)?\s*([\s\S]*?)```', raw)
    try:
        payload = json.loads((fence.group(1) if fence else raw).strip())
    except (ValueError, RecursionError):
        return ('truncation' if tags else 'json-parse'), tags + ['json_parse_failure']
    if not isinstance(payload, dict):
        return 'structure-schema', tags + ['operator-invalid-json-nonobject']
    if (isinstance(row.get('valid'), bool) or 'check' in row or row.get('feedback')):
        primary, checked_tags = classify(row)
        if primary != 'unknown':
            return primary, sorted(set(tags + checked_tags))
    if payload.get('action') in ('sandbox', 'simulate', 'request_modules'):
        return 'sandbox-refusal', tags  # Both registered arms are Mental; no COR charged for this.
    if row.get('command') in OPERATORS and payload.get('schema') != OPERATORS[row['command']]:
        return 'structure-schema', tags
    if followed or failure == 'static-check-failed':
        return 'operator-static-check', tags  # Checks do not preserve detailed feedback in this JSONL.
    return ('accepted' if success else 'unknown'), tags


def walk(root, issues):
    """Walk only actor output, not evaluation, traces, published copies or hidden pools."""
    transcripts, sidecars, corrections, insights = {}, {}, {}, set()
    def visit(folder):
        for p in sorted(folder.iterdir()):
            if protected(p) or p.name.startswith('.'):
                continue
            if redirected(p):
                issues.append('skipped redirected artifact: ' + str(p.relative_to(root)))
                continue
            if p.is_dir():
                visit(p)
            elif p.is_file():
                if p.name.endswith('.transcript.jsonl'):
                    transcripts[str(p)[:-len('.transcript.jsonl')]] = p
                elif p.name.endswith('.harness.json') and not re.search(r'\.r\d+(?:\.a\d+)?\.harness\.json$', p.name):
                    sidecars[str(p)[:-len('.harness.json')]] = p
                elif p.name == 'correction.json':
                    corrections[p.parent] = p
                elif re.fullmatch(r'meta-insight\.g\d+\.json', p.name):
                    insights.add(p.parent)
    for g in sorted(root.iterdir()):
        if not re.fullmatch(r'g\d+', g.name):
            continue
        if redirected(g):
            issues.append('skipped redirected generation: ' + g.name)
            continue
        if not g.is_dir():
            continue
        for name in ('proposal', 'me', 'singles'):
            d = g / name
            if redirected(d):
                issues.append('skipped redirected actor directory: ' + str(d.relative_to(root)))
            elif d.is_dir():
                visit(d)
    return transcripts, sidecars, corrections, insights


def stage_of(path):
    if '/singles/' in path:
        return 'single'
    for part, stage in [('mutate', 'mutation'), ('crossover', 'crossover'), ('insight', 'me1'), ('inject', 'me2')]:
        if re.search(r'/' + part + r'(?:-retry\d+)?/', path):
            return stage
    return 'author' if '/proposal/candidate-' in path else 'unknown'


def read_arm(root, arm):
    issues, sessions, rows, history = [], [], [], []
    def optional(p):
        if redirected(p.parent):
            issues.append('redirected parent: ' + str(p.relative_to(root)))
            return {}
        try:
            return object_at(p)
        except (OSError, ValueError) as e:
            issues.append(f'{p.relative_to(root)}: {e}')
            return {}

    ledger = None
    manifest = {}
    if root.is_dir():
        manifest = optional(root / 'inputs' / 'manifest.json')
        if manifest and manifest.get('arm') != arm:
            raise ValueError(f'manifest does not identify {arm}: {root}')
        raw = optional(root / 'budget' / 'ledger.json')
        if raw:
            try:
                ledger = ledger_summary(raw)
            except (TypeError, KeyError, ValueError, AttributeError) as e:
                issues.append(f'budget/ledger.json: {e}')
        hd = root / 'history'
        if not redirected(hd) and hd.is_dir():
            for p in sorted(hd.iterdir()):
                if not re.fullmatch(r'event-\d{5}\.json', p.name):
                    continue
                e = optional(p)
                if e.get('kind') == 'error':
                    # Stable metadata only. Keep a transient slot key for exact failure-attempt joins.
                    msg = str(e.get('message', ''))
                    slot = re.search(r'NE 位 (\d+)', msg)
                    attempt = re.search(r'attempt (\d+)/', msg)
                    history.append({'source': p.relative_to(root).as_posix(), 'generation': e.get('generation'),
                                    'stage': e.get('stage'), 'code': e.get('code'),
                                    'slot': int(slot[1]) if slot else None,
                                    'attempt': int(attempt[1]) if attempt else None})
        transcripts, harnesses, corrections, insights = walk(root, issues)
    else:
        issues.append('arm directory absent: no observed run; not evidence of zero provider spend')
        transcripts, harnesses, corrections, insights = {}, {}, {}, set()
    for d in sorted(set(corrections) | insights):
        possible = [d / 'operator']
        if stage_of(d.relative_to(root).as_posix() + '/') == 'me2':
            possible.append(d.parent / 'operator')
        if not any(str(p) in transcripts for p in possible):
            issues.append(f'{d.relative_to(root)}: operator sidecar without matching transcript; omitted from session mean')
    for key in sorted(transcripts.keys() | harnesses.keys()):
        file = transcripts.get(key)
        rel = Path(key + '.transcript.jsonl').relative_to(root).as_posix()
        stage = stage_of(rel)
        op = Path(key).name == 'operator'
        h = optional(harnesses[key]) if key in harnesses else {}
        session = {'transcript': rel, 'kind': 'operator' if op else 'harness', 'stage': stage,
                   'terminatedBy': h.get('terminatedBy'), 'admissible': h.get('admissible')}
        sessions.append(session)
        records = []
        if file:
            try:
                with file.open('rb') as f:
                    for line, data in enumerate(f, 1):
                        if not data.strip():
                            continue
                        try:
                            rec = json.loads(data)
                            if (not isinstance(rec, dict) or not nat(rec.get('turn')) or rec['turn'] < 1
                                    or 'command' not in rec or not isinstance(rec['command'], (str, type(None)))):
                                raise ValueError('not a harness/operator turn')
                        except (ValueError, RecursionError) as e:
                            issues.append(f'{rel}:{line}: {e}')
                            rec = None
                        records.append((line, rec))
            except OSError as e:
                issues.append(f'{rel}: {e}')
        else:
            issues.append(f'{rel}: no transcript for harness sidecar')
        if not h and not op:
            issues.append(f'{rel}: no readable paired harness sidecar')
        directory = Path(key).parent
        counts = []
        failure = None
        if op:
            # ME2 one response generates multiple candidates. attempts is copied to each child;
            # count the session ONCE, while repairs is allocated by candidate.
            counts = [optional(p) for d, p in corrections.items() if d == directory or
                      (stage == 'me2' and d.parent == directory)]
            ne = re.search(r'/ne-(\d+)/', rel)
            retry = re.search(r'/(?:crossover|insight|inject)-retry(\d+)/', rel)
            gen = re.match(r'g(\d+)/', rel)
            st = {'crossover': 'crossover', 'me1': 'me-insight', 'me2': 'me-inject'}.get(stage)
            matches = [e for e in history if gen and e['generation'] == int(gen[1]) and e['stage'] == st
                       and e['slot'] == (int(ne[1]) if ne else None) and e['attempt'] == (1 + int(retry[1]) if retry else 1)]
            failure = matches[0]['code'] if len(matches) == 1 else None
            session['schedulerFailureCode'] = failure
            session['correctionSidecars'] = counts
            if any(c.get('attempts') != len(records) for c in counts):
                issues.append(f'{rel}: correction.attempts != transcript lines')
        success = bool(counts and all(counts)) or directory in insights
        priced = ledger['configuredPricing'] if ledger else {}
        allowed = ledger['allowedModels'] if ledger else []
        for i, (line, r) in enumerate(records):
            following = i + 1 < len(records) and records[i + 1][1] is not None
            if r is None:
                primary, tags = 'unreadable-record', []
                r = {}
            elif op:
                primary, tags = operator_class(r, following, success, failure if i + 1 == len(records) else None)
            else:
                primary, tags = classify(r)
            model = r.get('model') or h.get('model') or (allowed[0] if allowed and len(allowed) == 1 else None)
            price = priced.get(model) if isinstance(priced, dict) and isinstance(model, str) else None
            if price is None and isinstance(priced, dict) and isinstance(model, str):
                price = next((v for k, v in priced.items() if k.lower() == model.lower()), None)
            if isinstance(price, dict):
                price = {**price, 'cachedInputCnyPerMillionTokens': price.get('cachedInputCnyPerMillionTokens', price.get('inputCnyPerMillionTokens'))}
                if not all(number(price.get(k)) for k in PRICE):
                    price = None
            else:
                price = None
            # Ledger charges zero when there is deliberately no pricing (loopback only).
            if ledger and priced == {} and ledger['configuredMaxCny'] is None:
                price = dict.fromkeys(PRICE, 0)
            row = {'source': f'{rel}:{line}', 'stage': stage, 'kind': session['kind'], 'turn': r.get('turn'),
                   'command': r.get('command'), 'model': model, 'primary': primary, 'tags': tags,
                   'finishReason': r.get('finishReason'), 'freeRetry': r.get('freeRetry') is True,
                   'observedFollowupToRejection': primary in FAILURES and following,
                   **usage_record(r, price)}
            rows.append(row)
        segment = rows[-len(records):] if records else []
        session['rows'] = len(records)
        session['observedFollowups'] = sum(r['observedFollowupToRejection'] for r in segment)
        if h:
            turn_numbers = [r.get('turn') for _, r in records if r is not None]
            # A transport error can increment stats.turns without a response row. A strict repair
            # can reuse the turn number without incrementing freeRetries. Do not invent either row.
            session['lastRecordedTurn'] = max(turn_numbers, default=None)
            session['missingTerminalResponse'] = str(h.get('error', '')).startswith('LLM 调用失败')
            ht = h.get('tokens') if isinstance(h.get('tokens'), dict) else {}
            if segment and all(r['usageStatus'] == 'complete' for r in segment):
                for counter, field in [('prompt', 'promptTokens'), ('completion', 'completionTokens')]:
                    if nat(ht.get(counter)) and sum(r[field] for r in segment) != ht[counter]:
                        issues.append(f'{rel}: sum of {field} != harness.tokens.{counter}')
            session['harnessCounters'] = {k: h.get(k) for k in ('turns', 'freeRetries', 'protocolErrors', 'gatedFinals', 'issueHistogram', 'responseEvents')}
            rc = h.get('routeCompare')
            if isinstance(rc, dict):
                session['routeCompare'] = {k: rc.get(k) for k in ('submitted', 'rejected', 'earlyDrafts', 'lateRefusals', 'status')}
            session['harnessDroppedAttempts'] = h.get('counters', {}).get('droppedAttempts')
            session['sandboxCorGranted'] = h.get('sandbox', {}).get('corGranted', 0)
        if op:
            # No accepted tool calls in Mental. A refused sandbox takes a turn but not a static repair.
            session['observedStaticCor'] = sum(r['observedFollowupToRejection'] for r in segment
                                                if r['primary'] in ('structure-schema', 'stage-gate', 'check-other', 'operator-static-check')
                                                and 'operator-invalid-json-nonobject' not in r['tags'])
            if counts and all(nat(c.get('repairs')) for c in counts):
                session['sidecarCor'] = sum(c['repairs'] for c in counts)
                if session['sidecarCor'] != session['observedStaticCor']:
                    issues.append(f'{rel}: static COR follow-ups disagree with correction sidecars')
    return {'arm': arm, 'directory': str(root), 'runId': manifest.get('runId'),
            'trainingSummaryPresent': (not redirected(root / 'training-summary.json') and (root / 'training-summary.json').is_file()),
            'ledger': ledger, 'issues': issues, 'schedulerErrors': history, 'sessions': sessions, 'requests': rows}


def readings(rows):
    known = [r for r in rows if r['usageStatus'] == 'complete']
    split = [r for r in rows if r['cacheSource']]
    hit = sum(r['cacheHit'] for r in split)
    miss = sum(r['cacheMiss'] for r in split)
    # Partial usage is observable, but the budget does NOT settle one-sided usage at this price.
    return {'rows': len(rows), 'readableRequests': sum(r['primary'] != 'unreadable-record' for r in rows),
            'completeUsageRequests': len(known), 'usageStatuses': dict(Counter(r['usageStatus'] for r in rows)),
            'observedPromptTokens': sum(r['promptTokens'] or 0 for r in rows),
            'observedCompletionTokens': sum(r['completionTokens'] or 0 for r in rows),
            'tokensOnCompleteUsage': sum(r['promptTokens'] + r['completionTokens'] for r in known),
            'promptCacheHitTokens': hit, 'promptCacheMissTokens': miss, 'requestsWithCacheSplit': len(split),
            'weightedCacheRateOnKnownSplits': ratio(hit, hit + miss),
            'registeredCnyOnCompleteUsage': sum(r['registeredMicroCny'] for r in known) / MILLION,
            'noDiscountCnyOnCompleteUsage': sum(charge(r['promptTokens'], r['completionTokens'], 0, PRICE) for r in known) / MILLION,
            'tariffReconstructedCnyOnCompleteUsage': (sum(r['ledgerTariffMicroCny'] for r in known) / MILLION
                                                      if all(r['ledgerTariffMicroCny'] is not None for r in known) else None),
            'primaryExclusive': dict(Counter(r['primary'] for r in rows)),
            'overlappingTags': dict(Counter(t for r in rows for t in r['tags'])),
            'usageIssues': dict(Counter(t for r in rows for t in r['usageIssues'])),
            'freeReasks': sum(r['freeRetry'] for r in rows)}


def summarize(arms):
    rows = [r for arm in arms for r in arm['requests']]
    sessions = [s for arm in arms for s in arm['sessions']]
    ledgers = [arm['ledger'] for arm in arms if arm['ledger'] is not None]
    n = len(arms)
    all_ledgers = len(ledgers) == n
    def total(k):
        return sum(l['totals'][k] for l in ledgers) if all_ledgers else None
    first = total('callsReserved') - total('callsRetried') if all_ledgers else None
    cost = (sum(micro(l['committedCny']) for l in ledgers) / MILLION if all_ledgers else None)
    sample = readings(rows)
    actual = sample['tariffReconstructedCnyOnCompleteUsage']
    count = sample['readableRequests']
    tokens = sample['tokensOnCompleteUsage']
    delta_cny = ((sum(micro(l['totals']['cnySpent']) for l in ledgers) - micro(actual)) / MILLION
                 if all_ledgers and actual is not None else None)
    checks = {'reservedMinusReadableRequests': total('callsReserved') - count if all_ledgers else None,
              'acceptedSettlementsMinusReadableRequests': (total('callsSettled') - total('callsModelMismatch')
                                                          - total('callsModelUnverifiable') - count if all_ledgers else None),
              'knownUsageSettlementsMinusCompleteUsageRows': (sum(l['knownUsageSettlementsExcludingDiscards'] for l in ledgers)
                                                            - sample['completeUsageRequests'] if all_ledgers else None),
              'ledgerSettledTokensMinusCompleteUsageTokens': total('tokensSettled') - tokens if all_ledgers else None,
              'ledgerUsageCnyMinusTariffReconstruction': delta_cny}
    # The sum of opposite errors in two arms is not a reconciliation.
    complete = (all_ledgers and bool(total('callsReserved')) and all(l['callCountsConsistent'] for l in ledgers)
                and all(v == 0 for v in checks.values()) and not sample['usageIssues'] and
                len(rows) == count == sample['completeUsageRequests'] and not any(a['issues'] for a in arms))
    if n > 1:
        complete = complete and all(a['summary']['allReservedUsageReconciled'] or a['summary']['zeroDispatchLedger'] for a in arms)
    zero = (all_ledgers and total('callsReserved') == 0 and not rows and all(l['callCountsConsistent'] for l in ledgers)
            and all(v == 0 for v in checks.values()) and not any(a['issues'] for a in arms))
    full_cache = complete and len(rows) == sample['requestsWithCacheSplit']
    ops = [s for s in sessions if s['kind'] == 'operator']
    normal = [s for s in sessions if s['kind'] == 'harness']
    return {'ledgerArmsAvailable': len(ledgers), 'armsExpected': n, 'ledgerTotals': {k: total(k) for k in COUNT_KEYS},
            'settledFromKnownUsageCny': (sum(micro(l['totals']['cnySpent']) for l in ledgers) / MILLION if all_ledgers else None),
            'conservativeClosedCny': (sum(micro(l['totals']['cnyUpperBound']) for l in ledgers) / MILLION if all_ledgers else None),
            'openCallCount': sum(len(l['openCalls']) for l in ledgers) if all_ledgers else None,
            'openCny': sum(micro(l['openCny']) for l in ledgers) / MILLION if all_ledgers else None,
            'openTokens': sum(l['openTokens'] for l in ledgers) if all_ledgers else None,
            'committedTokens': sum(l['committedTokens'] for l in ledgers) if all_ledgers else None,
            'committedCny': cost, 'lightCapCny': 10*n, 'withinLightCap': None if cost is None else cost <= 10*n,
            'headroomCny': None if cost is None else (10*n*MILLION - micro(cost)) / MILLION,
            'retryShareOfReservedDispatches': ratio(total('callsRetried'), total('callsReserved')),
            'extraDispatchesPerInitialDispatch': ratio(total('callsRetried'), first),
            'readableRequestsOverReservations': ratio(count, total('callsReserved')),
            'completeUsageOverReservations': ratio(sample['completeUsageRequests'], total('callsReserved')),
            'readableRequestsOverAcceptedSettlements': ratio(count, None if not all_ledgers else total('callsSettled') - total('callsModelMismatch') - total('callsModelUnverifiable')),
            'primaryRejectionsOverReadableRequests': ratio(sum(v for k, v in sample['primaryExclusive'].items() if k in FAILURES), count),
            'allReservedUsageReconciled': bool(complete), 'zeroDispatchLedger': bool(zero), 'differences': checks,
            'fullRunTokenWeightedCacheHitRate': sample['weightedCacheRateOnKnownSplits']['value'] if full_cache else None,
            'observed': sample, 'byStage': {s: readings([r for r in rows if r['stage'] == s]) for s in sorted({r['stage'] for r in rows})},
            'byTranscriptKind': {k: readings([r for r in rows if r['kind'] == k]) for k in ('harness', 'operator')},
            'observedFollowupsPerSession': ratio(sum(s['observedFollowups'] for s in sessions), len(sessions)),
            'observedHarnessFollowupsPerSession': ratio(sum(s['observedFollowups'] for s in normal), len(normal)),
            'observedOperatorStaticCorPerSession': ratio(sum(s['observedStaticCor'] for s in ops), len(ops)),
            'harnessTermination': dict(Counter(s['terminatedBy'] or 'unknown' for s in normal)),
            'unknownLastOperatorOutcome': sum(r['primary'] == 'unknown' and r['kind'] == 'operator' for r in rows)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--v3', required=True, type=Path, help='exact v3-me-mental directory')
    parser.add_argument('--v4', required=True, type=Path, help='exact v4-me-mental directory')
    parser.add_argument('--out', type=Path, help='exclusive new .json outside the input directories (default: stdout)')
    args = parser.parse_args()
    try:
        roots = [safe_argument(d.absolute()) for d in (args.v3, args.v4)]
        if roots[0] == roots[1] or any(a in b.parents for a, b in (roots, roots[::-1])):
            raise ValueError('expected two distinct, disjoint arm directories')
        if any(r.name != a for r, a in zip(roots, ARMS)):
            raise ValueError('give the exact arm directories (v3-me-mental and v4-me-mental), not an experiment root')
        out = safe_argument(args.out.absolute()) if args.out is not None else None
        if out is not None and (out.suffix.lower() != '.json' or any(out == d or d in out.parents for d in roots)):
            raise ValueError('--out must be a new .json file outside both input arms')
        arms = [read_arm(root, arm) for root, arm in zip(roots, ARMS)]
        for arm in arms:
            arm['summary'] = summarize([arm])
        report = {'schema': 'v4-route-a-light-cost/1', 'scope': 'post-stop local evidence; not a provider invoice or a success/strength verdict',
                  'historicalPeakCnyPerMillionTokens': PRICE, 'supplierInvoiceCny': None,
                  'pair': summarize(arms), 'arms': arms,
                  'definitions': {
                      'commitment': 'usage-priced settled (including known-usage discards) + closed conservative upper bound + open call reservations. Failures and reaped stale calls charge upper bounds; discard usage may or may not be known. usageMissing counts only accepted settlements missing usage, not all failures. Reservation refusals are not dispatched.',
                      'requestAttribution': 'One source = path:physical JSONL line, not turn, reservation ID or provider ID. Closed IDs and historical reservation amounts are not retained as a full journal. Recent events are bounded. Missing dispatches cannot be distributed to stages. Inspect per-arm differences; discarded usage may legitimately be absent from transcripts.',
                      'price': 'Historical peak tariff replay: round EACH complete request to nearest micro-CNY; use validated hit+miss, else cached_tokens, else price all prompt tokens as uncached (not measured zero hits). Ledger reconciliation uses ledger tariff separately. Partial sums are observed usage only, not the bill. No time-of-day discounts inferred.',
                      'categories': 'One primary per nonblank line; unreadable-record is a file defect, not a model parse failure. Overlapping tags count once per row and must not be added to primary counts. Accepted feedback is not scanned for schema/stage vocabulary. Unknown validation subtypes stay unknown/check-other.',
                      'correction': 'Harness: observed next response after rejection within the same transcript, not turns minus one. A terminal rejection is counted but has no observed follow-up. Operator: Mental static COR after failed checks (not normal pipeline turns, refused sandbox turns, outer candidate-slot retries, or transport retries). ME2 is one session, even with multiple children. An operator with no final verdict/sidecar is not assumed accepted.',
                      'denominators': 'Session means include observed sessions, successful or not; files not written cannot be sampled. Retry share = ledger.callsRetried / callsReserved; intensity = callsRetried / (callsReserved - callsRetried), not fraction of logical calls retried. Zero denominators and missing ledgers are null, not zero. Partial cache rate weights only prompt tokens with known split; full rate requires all reservations reconciled.'}}
        text = json.dumps(report, ensure_ascii=True, indent=2, allow_nan=False) + '\n'
        if out is None:
            sys.stdout.write(text)
        else:
            with out.open('x', encoding='utf-8', newline='\n') as f:
                f.write(text)
    except (OSError, ValueError, RecursionError) as e:
        parser.exit(2, f'audit: {e}\n')


if __name__ == '__main__':
    main()
