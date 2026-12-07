-- Per-garment program charges (Cintas "Advantage" lines and other vendors'
-- equivalents) get their own fee types. Without them the extractor files them
-- under facility service charge or admin fee, which skews those averages.
-- The extraction prompt lists only slug, name and subcategory, so the name
-- carries the vendor wording the model needs to recognise the line.
insert into public.products (slug, name, category, subcategory, common_billing_unit, description) values
  ('fee-garment-replacement-program', 'Garment replacement program (Cintas Uniform Advantage)', 'fees', 'program', 'per-item-per-week',
   'Per-garment charge covering replacement of worn garments, e.g. Cintas Uniform Advantage'),
  ('fee-garment-prep-program',        'Garment prep program (Cintas Prep Advantage)',             'fees', 'program', 'per-item-per-week',
   'Per-garment charge covering preparation of new or replacement garments, e.g. Cintas Prep Advantage'),
  ('fee-emblem-program',              'Emblem program (Cintas Emblem Advantage)',                 'fees', 'program', 'per-item-per-week',
   'Per-garment charge covering emblems on garments, e.g. Cintas Emblem Advantage')
on conflict (slug) do nothing;
