-- Some channels sent a missing name part as the word "null" or "undefined", and guests were stored as "Asha Rao null".
-- Drop those words. Safe to run again: a cleaned name no longer matches. A name with nothing left becomes "Guest".
UPDATE "guests"
SET "full_name" = COALESCE(
  NULLIF(btrim(regexp_replace(regexp_replace("full_name", '(^|\s)(null|undefined)(?=\s|$)', ' ', 'gi'), '\s+', ' ', 'g')), ''),
  'Guest'
)
WHERE "full_name" ~* '(^|\s)(null|undefined)(\s|$)';
