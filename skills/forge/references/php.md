# PHP

## Detect
Inspect composer.json, composer.lock, phpunit.xml and required extensions.

## Static checks
Run php -l per file and local PHPStan or Psalm.

## Exercise
Use vendor/bin/phpunit --fail-on-empty-test-suite where supported. Exercise request validation and compare database effects.

## Failure example
Loose equality treats a string zero as false. Assert separate handling for missing and zero values.

## Boundary
Review bootstrap and Composer scripts. Keep real service credentials out of fixtures.
