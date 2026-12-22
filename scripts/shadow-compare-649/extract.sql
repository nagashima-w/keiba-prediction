WITH target AS (
  SELECT a.id, a.race_id, r.race_date, a.analyzed_at, a.start_time
  FROM analyses a
  JOIN race_archive r ON r.race_id = a.race_id AND r.kind = 'central'
  WHERE r.race_date BETWEEN '2026-11-08' AND '2026-12-19'
    AND EXISTS (SELECT 1 FROM analysis_shadow_probs s WHERE s.analysis_id = a.id AND s.model = 'lr649-odds-2026-11-07')
    AND EXISTS (SELECT 1 FROM analysis_shadow_probs s WHERE s.analysis_id = a.id AND s.model = 'lr649-noodds-2026-11-07')
)
SELECT t.race_id, t.race_date, t.id AS analysis_id, t.analyzed_at, t.start_time, h.umaban,
  ah.adjusted_prob, h.market_q,
  o.win_prob AS odds_win, o.top2_prob AS odds_top2, o.top3_prob AS odds_top3,
  n.win_prob AS noodds_win, n.top2_prob AS noodds_top2, n.top3_prob AS noodds_top3,
  x.finish_position, x.scratched
FROM target t
JOIN analysis_shadow_horses h ON h.analysis_id = t.id
LEFT JOIN analysis_horses ah ON ah.analysis_id = t.id AND ah.umaban = h.umaban
LEFT JOIN analysis_shadow_probs o ON o.analysis_id = t.id AND o.umaban = h.umaban AND o.model = 'lr649-odds-2026-11-07'
LEFT JOIN analysis_shadow_probs n ON n.analysis_id = t.id AND n.umaban = h.umaban AND n.model = 'lr649-noodds-2026-11-07'
LEFT JOIN race_results x ON x.race_id = t.race_id AND x.umaban = h.umaban
ORDER BY t.race_date, t.race_id, t.id, h.umaban
