# usl-query

`usl-query` is the storage-independent SessionQL contract crate. It provides
the typed Query IR, validation, text parsing, and deterministic canonical
printing used by SESDB.

The crate intentionally contains no storage, authorization, or execution code.
Consumers must discover executor capabilities before submitting a plan. The
`v0.4.0-alpha.0` contract supports the public Query IR while the text parser and
canonical printer implement the explicitly tested foundation subset.
