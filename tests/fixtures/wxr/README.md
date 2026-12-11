# WXR fixtures

Real WordPress export files, used unchanged by the importer tests
(`tests/scripts/import.test.ts`, `tests/worker/import.test.ts`, `admin/test/import.test.ts`).

| File                              | Source                                                                                                     | Licence                                              |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `themeunittestdata.wordpress.xml` | [WordPress/theme-test-data](https://github.com/WordPress/theme-test-data) (`master`)                       | GPL-2.0-or-later, © the WordPress contributors       |
| `a11y-theme-unit-test-data.xml`   | [wpaccessibility/a11y-theme-unit-test](https://github.com/wpaccessibility/a11y-theme-unit-test) (`master`) | GPL-2.0-or-later, © the WordPress Accessibility Team |

They are test data only: nothing from them is shipped in the worker, the admin or the theme. To
refresh them, download the files again from those repositories and re-run the tests; counts asserted
in the tests may need updating.
