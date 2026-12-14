<?php
/**
 * DSS Opportunity Radar data store: the board's documents in this site's database,
 * served to the board through /radar/api/ (session, sync, docs).
 */
defined( 'ABSPATH' ) || exit;

final class DSS_Radar_Store {

	const COLLS  = array( 'opportunities', 'applications', 'nudges', 'team', 'library', 'suppliers', 'pricelist', 'pricewatch', 'documents', 'meta' );
	const DB_VER = '1';
	/** sha256 of the import key held by the people who maintain the board. */
	const IMPORT_HASH = 'fd5a18bb961f0b5dd4024108c65e49d92074b64a11d6305afb12329f4cac0497';

	public static function docs_table() {
		global $wpdb;
		return $wpdb->prefix . 'dssr_docs';
	}

	public static function changes_table() {
		global $wpdb;
		return $wpdb->prefix . 'dssr_changes';
	}

	public static function install() {
		global $wpdb;
		if ( get_option( 'dssr_db_ver' ) === self::DB_VER ) {
			return;
		}
		require_once ABSPATH . 'wp-admin/includes/upgrade.php';
		$c = $wpdb->get_charset_collate();
		dbDelta( 'CREATE TABLE ' . self::docs_table() . " (
			coll varchar(32) NOT NULL,
			id varchar(80) NOT NULL,
			data longtext NOT NULL,
			version int(10) unsigned NOT NULL DEFAULT 1,
			updated datetime NOT NULL,
			PRIMARY KEY  (coll,id)
		) $c;" );
		dbDelta( 'CREATE TABLE ' . self::changes_table() . " (
			seq bigint(20) unsigned NOT NULL AUTO_INCREMENT,
			coll varchar(32) NOT NULL,
			doc_id varchar(80) NOT NULL,
			at datetime NOT NULL,
			PRIMARY KEY  (seq),
			KEY coll_doc (coll,doc_id)
		) $c;" );
		update_option( 'dssr_db_ver', self::DB_VER, false );
	}

	private static function out( $code, $body ) {
		nocache_headers();
		status_header( $code );
		header( 'Content-Type: application/json; charset=utf-8' );
		header( 'X-Content-Type-Options: nosniff' );
		header( 'X-Robots-Tag: noindex, nofollow' );
		echo wp_json_encode( $body );
		exit;
	}

	private static function fail( $code, $msg, $c = '' ) {
		self::out( $code, array_filter( array( 'error' => $msg, 'code' => $c ) ) );
	}

	private static function body() {
		$raw = file_get_contents( 'php://input' );
		$obj = json_decode( (string) $raw );
		if ( ! is_object( $obj ) ) {
			self::fail( 400, 'The request could not be read.' );
		}
		return $obj;
	}

	public static function handle( $file ) {
		self::install();
		$m = isset( $_SERVER['REQUEST_METHOD'] ) ? strtoupper( (string) $_SERVER['REQUEST_METHOD'] ) : 'GET';
		switch ( $file ) {
			case 'session.php':
				if ( 'POST' === $m ) {
					self::out( 200, array( 'ok' => true ) );
				}
				$u = wp_get_current_user();
				self::out( 200, array(
					'user' => array( 'name' => $u && $u->ID ? $u->display_name : 'Office', 'email' => $u && $u->ID ? $u->user_email : '', 'role' => 'admin', 'canWrite' => true, 'costView' => true, 'manage' => true ),
					'csrf' => wp_create_nonce( 'dss_radar' ),
				) );
				break;
			case 'sync.php':
				if ( 'GET' !== $m ) {
					self::fail( 405, 'Use GET.' );
				}
				self::sync();
				break;
			case 'docs.php':
				if ( 'POST' !== $m ) {
					self::fail( 405, 'Use POST.' );
				}
				$tok = isset( $_SERVER['HTTP_X_CSRF_TOKEN'] ) ? sanitize_text_field( wp_unslash( $_SERVER['HTTP_X_CSRF_TOKEN'] ) ) : '';
				if ( ! wp_verify_nonce( $tok, 'dss_radar' ) ) {
					self::fail( 403, 'The page has expired. Refresh and try again.', 'permission-denied' );
				}
				self::write( self::body() );
				break;
			case 'import.php':
				if ( 'POST' !== $m ) {
					self::fail( 405, 'Use POST.' );
				}
				$key = isset( $_SERVER['HTTP_X_IMPORT_KEY'] ) ? (string) $_SERVER['HTTP_X_IMPORT_KEY'] : '';
				if ( '' === $key || ! hash_equals( self::IMPORT_HASH, hash( 'sha256', $key ) ) ) {
					self::fail( 403, 'Not allowed.' );
				}
				self::write( self::body(), true );
				break;
			case 'admin.php':
				self::fail( 503, 'Admin replies are not available on this board yet.', 'unavailable' );
				break;
			default:
				self::fail( 404, 'Not found.', 'not-found' );
		}
	}

	private static function seq() {
		global $wpdb;
		return (int) $wpdb->get_var( 'SELECT COALESCE(MAX(seq),0) FROM ' . self::changes_table() );
	}

	private static function rows_out( $rows ) {
		$o = array();
		foreach ( $rows as $r ) {
			$d = json_decode( $r->data );
			if ( ! is_object( $d ) ) {
				continue;
			}
			$o[] = array( 'id' => $r->id, 'data' => $d, 'version' => (int) $r->version );
		}
		return $o;
	}

	private static function sync() {
		global $wpdb;
		$since = isset( $_GET['since'] ) && ctype_digit( (string) $_GET['since'] ) ? (int) $_GET['since'] : 0;
		$colls = self::COLLS;
		if ( ! empty( $_GET['c'] ) && is_string( $_GET['c'] ) ) {
			$colls = array_values( array_intersect( self::COLLS, explode( ',', (string) $_GET['c'] ) ) );
		}
		$seq     = self::seq();
		$full    = $since <= 0 || $since > $seq;
		$docs    = new stdClass();
		$deleted = new stdClass();
		$t       = self::docs_table();
		if ( $full ) {
			foreach ( $colls as $c ) {
				$docs->$c = self::rows_out( $wpdb->get_results( $wpdb->prepare( "SELECT id, data, version FROM $t WHERE coll = %s", $c ) ) );
			}
		} elseif ( $since < $seq ) {
			$ch = $wpdb->get_results( $wpdb->prepare( 'SELECT DISTINCT coll, doc_id FROM ' . self::changes_table() . ' WHERE seq > %d AND seq <= %d', $since, $seq ) );
			$by = array();
			foreach ( $ch as $r ) {
				if ( in_array( $r->coll, $colls, true ) ) {
					$by[ $r->coll ][] = $r->doc_id;
				}
			}
			foreach ( $by as $c => $ids ) {
				$ids   = array_values( array_unique( $ids ) );
				$ph    = implode( ',', array_fill( 0, count( $ids ), '%s' ) );
				$rows  = $wpdb->get_results( $wpdb->prepare( "SELECT id, data, version FROM $t WHERE coll = %s AND id IN ($ph)", array_merge( array( $c ), $ids ) ) );
				$found = self::rows_out( $rows );
				if ( $found ) {
					$docs->$c = $found;
				}
				$have = wp_list_pluck( $found, 'id' );
				$gone = array_values( array_diff( $ids, $have ) );
				if ( $gone ) {
					$deleted->$c = $gone;
				}
			}
		}
		self::out( 200, array( 'seq' => $seq, 'full' => $full, 'docs' => $docs, 'deleted' => $deleted ) );
	}

	private static function path( $p ) {
		$parts = explode( '/', (string) $p );
		if ( 2 !== count( $parts ) || ! in_array( $parts[0], self::COLLS, true ) || ! preg_match( '/^[A-Za-z0-9_.:-]{1,80}$/', $parts[1] ) ) {
			self::fail( 400, 'Unknown item.' );
		}
		return $parts;
	}

	private static function log_change( $coll, $id ) {
		global $wpdb;
		$wpdb->insert( self::changes_table(), array( 'coll' => $coll, 'doc_id' => $id, 'at' => current_time( 'mysql', true ) ) );
	}

	private static function write( $in, $import = false ) {
		global $wpdb;
		$ops = isset( $in->ops ) ? $in->ops : array( $in );
		$max = $import ? 5000 : 200;
		if ( ! is_array( $ops ) || ! $ops || count( $ops ) > $max ) {
			self::fail( 400, 'Send between 1 and ' . $max . ' changes.' );
		}
		$t       = self::docs_table();
		$results = array();
		$wpdb->query( 'START TRANSACTION' );
		foreach ( $ops as $op ) {
			if ( ! is_object( $op ) ) {
				$wpdb->query( 'ROLLBACK' );
				self::fail( 400, 'The request could not be read.' );
			}
			$kind = isset( $op->op ) ? (string) $op->op : '';
			if ( 'add' === $kind ) {
				$kind     = 'set';
				$op->path = (string) $op->path . '/' . wp_generate_password( 20, false, false );
			}
			list( $coll, $id ) = self::path( isset( $op->path ) ? $op->path : '' );
			$cur = $wpdb->get_row( $wpdb->prepare( "SELECT data, version FROM $t WHERE coll = %s AND id = %s FOR UPDATE", $coll, $id ) );
			if ( 'delete' === $kind ) {
				if ( $cur ) {
					$wpdb->delete( $t, array( 'coll' => $coll, 'id' => $id ) );
					self::log_change( $coll, $id );
				}
				$results[] = array( 'path' => "$coll/$id", 'deleted' => true );
				continue;
			}
			$data = isset( $op->data ) ? $op->data : null;
			if ( ! is_object( $data ) ) {
				$wpdb->query( 'ROLLBACK' );
				self::fail( 400, 'The document must be an object.' );
			}
			unset( $data->id );
			if ( 'update' === $kind ) {
				if ( ! $cur ) {
					$wpdb->query( 'ROLLBACK' );
					self::fail( 404, 'That item no longer exists.', 'not-found' );
				}
				$doc = json_decode( $cur->data );
				if ( ! is_object( $doc ) ) {
					$doc = new stdClass();
				}
				foreach ( get_object_vars( $data ) as $k => $v ) {
					if ( '' !== $k ) {
						$doc->$k = $v;
					}
				}
				$data = $doc;
			} elseif ( 'set' !== $kind ) {
				$wpdb->query( 'ROLLBACK' );
				self::fail( 400, 'Unknown operation.' );
			}
			$json = wp_json_encode( $data );
			if ( strlen( $json ) > 1048576 ) {
				$wpdb->query( 'ROLLBACK' );
				self::fail( 413, 'That item is too large.' );
			}
			$ver = $cur ? (int) $cur->version + 1 : 1;
			$now = current_time( 'mysql', true );
			if ( $cur ) {
				$wpdb->update( $t, array( 'data' => $json, 'version' => $ver, 'updated' => $now ), array( 'coll' => $coll, 'id' => $id ) );
			} else {
				$wpdb->insert( $t, array( 'coll' => $coll, 'id' => $id, 'data' => $json, 'version' => $ver, 'updated' => $now ) );
			}
			self::log_change( $coll, $id );
			$results[] = array( 'path' => "$coll/$id", 'version' => $ver );
		}
		$wpdb->query( 'COMMIT' );
		self::out( 200, array( 'seq' => self::seq(), 'results' => $results ) );
	}
}
