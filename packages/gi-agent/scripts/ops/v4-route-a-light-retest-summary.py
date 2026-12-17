#!/usr/bin/env python3
# Copyright (C) 2026 Piovium Labs
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Reconcile two completed light runs using their saved cost and V1 trace audits. Writes JSON to stdout only."""
from decimal import Decimal
from itertools import product
from pathlib import Path
from statistics import mean
import json


ROOT = Path(__file__).resolve().parents[2] / 'output'
ARMS = ('v3-me-mental', 'v4-me-mental')


def read(p):
    return json.loads(p.read_text(encoding='utf-8'))


def check(condition, message):
    if not condition:
        raise ValueError(message)


def run(n):
    directory = ROOT / ('v4-route-a-analysis-light-repository-' + n)
    reports = read(directory / 'cost.json'), read(directory / 'paired.json')
    cost, paired = reports
    check(paired['schema'] == 'route-a-light-paired/1' and cost['schema'] == 'v4-route-a-light-cost/1', 'unexpected report')
    check([r['arm'] for r in cost['arms']] == [r['arm'] for r in paired['arms']] == list(ARMS), 'missing or unexpected arm')
    def close_known(s, failed):
        diff = s['differences']
        check(s['withinLightCap'] and s['openCallCount'] == 0 and diff['reservedMinusReadableRequests'] == failed, 'unexpected missing response or open account')
        check(all(v == 0 for k,v in diff.items() if k != 'reservedMinusReadableRequests'), 'unreconciled accepted-usage/tariff difference')
        check(s['allReservedUsageReconciled'] == (failed == 0), 'full coverage flag disagreement')
    close_known(cost['pair'], cost['pair']['ledgerTotals']['callsFailed'])
    result = {}
    for audit, traces in zip(cost['arms'], paired['arms']):
        arm = audit['arm']
        dir_ = ROOT / ('v4-route-a-paid-light-repository-' + n) / arm
        ledger = read(dir_ / 'budget/ledger.json')
        checkpoint = read(dir_ / 'checkpoint-g1.json')
        training = read(dir_ / 'training-summary.json')
        summary = audit['summary']
        counts = ledger['totals']
        games = counts['gamesSettled']
        calls = counts['callsReserved']
        check(training['checkpoints'][-1]['ratedHash'] == traces['ratedHash'] == checkpoint['ratedHash'], 'wrong final hash')
        check(traces['state'] == checkpoint['ratedPhase'] == 'published', 'missing published rating')
        check(checkpoint['spent']['games'] == games == counts['gamesReserved'] - counts['gamesReleased'] and games <= 416, 'game discrepancy')
        close_known(summary, counts['callsFailed'])
        check(not ledger['open'] and calls == counts['callsSettled'] + counts['callsFailed'] and summary['completeUsageOverReservations']['numerator'] == counts['callsSettled'], 'unexplained reservations or open account')
        check(summary['committedCny'] <= 10 and summary['settledFromKnownUsageCny'] == counts['cnySpent'] and summary['conservativeClosedCny'] == counts['cnyUpperBound'] and Decimal(str(counts['cnySpent'])) + Decimal(str(counts['cnyUpperBound'])) == Decimal(str(summary['committedCny'])), 'unreconciled paid and conservative amounts')
        check(Decimal(str(summary['committedCny'])) == Decimal(str(checkpoint['spent']['cny'])), 'ledger/checkpoint discrepancy')
        result[arm] = {'games': games, 'requests': calls, 'usagePricedCny': counts['cnySpent'], 'conservativeCny':counts['cnyUpperBound'], 'committedCny':summary['committedCny'], 'failed':counts['callsFailed'], 'tokens': counts['tokensSettled'], 'tokenWeightedCacheRate': summary['fullRunTokenWeightedCacheHitRate'], 'knownTokenCacheRate':summary['observed']['weightedCacheRateOnKnownSplits'], 'transcripts': summary['readableRequestsOverReservations'], 'publishedPortfolioId': traces['portfolioId']}
    result['pair'] = {k:cost['pair'][k] for k in ('openCallCount','settledFromKnownUsageCny','committedCny','headroomCny','fullRunTokenWeightedCacheHitRate','readableRequestsOverReservations')}
    return result, paired


def compare(a, b):
    check([r['seeds'] for r in a['arms']] == [r['seeds'] for r in b['arms']], 'different seeds')
    check(all(sorted(r['byKey']) == sorted(a['arms'][0]['byKey']) for p in (a,b) for r in p['arms']), 'different opponent/seat/seed cells')
    r, s = a['paired'], b['paired']
    check(list(r['opponents']) == list(s['opponents']) and len(r['opponents']) == 3, 'different opponents')
    def block(x, y):
        deltas = [v-u for u,v in zip(x['rawSeedDeltas'], y['rawSeedDeltas'])]
        check(len(deltas) == 4, 'expected four raw seed blocks')
        samples = sorted(mean(seq) for seq in product(deltas, repeat=4))
        return {'01': x, '02': y, 'changeInV4MinusV3': mean(deltas), 'exactBlockBootstrapChangeInterval95': [samples[6], samples[249]]}
    return {'overall':block(r['overall'],s['overall']), 'byOpponent': {o:block(r['opponents'][o],s['opponents'][o]) for o in r['opponents']}}


if __name__ == '__main__':
    first, a = run('01')
    second, b = run('02')
    print(json.dumps({'schema':'v4-light-retest/1', 'scope':'Two stochastic author runs; reused V1 diagnostic seeds, not held-out. Within-run 95% interval from paired audit; change interval exact 4^4 raw-seed cluster bootstrap, not model-to-model variability. Amounts are ledger peak-tariff charges, not invoices.', 'accounting':{'01':first, '02':second}, 'paired':compare(a,b)}, indent=2, allow_nan=False))
