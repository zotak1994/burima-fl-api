'use strict';
const mongoose = require( 'mongoose' );
const dayjs = require( '../../utils/day' );
const { CalmService } = require( '../../../system/core/CalmService' );
const { CalmError } = require( '../../../system/core/CalmError' );
const {
    stockEngine, startOfDay, endOfDayExclusive, money: round2
} = require( '../stock/stock.engine' );
const {
    money, clientFigure, normaliseLines, assertNotFutureDate, listFilters
} = require( '../stock/stock-lines' );

const asId = ( v ) => new mongoose.Types.ObjectId( String( v ) );

/**
 * Read the window a report asks for — both ends inclusive calendar days, the
 * same contract the stock report uses. `?date=` is the single-day shorthand.
 * @param { Object } query
 * @returns { { from: Date, to: Date } }
 */
function readRange( query ) {
    if ( !query.from && !query.to && !query.date ) {
        throw new CalmError(
            'VALIDATION_ERROR',
            'A sales report needs a date range: send from and to, or date.'
        );
    }
    if ( query.date ) {
        const day = startOfDay( query.date );
        return { 'from': day, 'to': day };
    }
    const from = startOfDay( query.from || query.to );
    const to = startOfDay( query.to || query.from );
    if ( to < from ) {
        throw new CalmError(
            'VALIDATION_ERROR', 'The sales range ends before it starts.'
        );
    }
    return { from, to };
}

class SaleService extends CalmService {
    // Setting Global Populate to apply in Get All & Get Single
    populateFields = [
        { path: 'shop', select: 'name phone displayNumber' },
        { path: 'items.product', select: 'name code mainUnit alternateUnit' },
        { path: 'createdBy', select: 'name email' },
        { path: 'confirmedBy', select: 'name email' }
    ];
    // Nothing on a sale is text any more, so there is nothing to search:
    // the listing filters by shop, status and date instead.
    searchFields = [];

    constructor( model ) {
        super( model );
    }

    /**
     * Newest first by default: a sales screen is about what just went out.
     */
    async getAll( query, ops = {} ) {
        // ?from=&to= (inclusive days) and ?createdBy= — see listFilters.
        // eslint-disable-next-line no-param-reassign
        query = listFilters( query );
        if ( !query.sortBy && !query.sort ) {
            // eslint-disable-next-line no-param-reassign
            query = { ...query, sortBy: { 'date': -1, 'createdAt': -1 } };
        }
        return super.getAll( query, ops );
    }

    /**
     * Validate the lines and work out the totals.
     *
     * A sale is priced at the MRP, so a line that names no rate takes the
     * product's — and its amount is then the MRP times the quantity. The bill
     * is the sum of the lines and nothing else: no discount, no round off.
     * @param { Array } items
     * @param { * } shopId
     * @param { Object } [totals]
     */
    async normaliseItems( items, shopId, totals = {} ) {
        return normaliseLines( {
            items, shopId, totals, 'fallbackRate': 'mrp'
        } );
    }

    /**
     * The four takings figures, as entered.
     *
     * Validated only for being usable numbers — nothing here is checked
     * against the bill, because what was counted is what gets recorded.
     * @param { Object } data - the incoming payload
     * @returns { Object | undefined } undefined when the client sent none
     */
    payment( data ) {
        if ( !data.payment || typeof data.payment !== 'object' ) {
            return undefined;
        }
        const out = {};
        [ 'cash', 'qr', 'card', 'expense' ].forEach( ( key ) => {
            const label = key === 'qr' ? 'QR' : key;
            out[ key ] = clientFigure( data.payment[ key ], label ) || 0;
        } );
        return out;
    }

    /** The bill: the lines added up. */
    bill( totals ) {
        return {
            'totalQty': totals.totalQty,
            'totalAmount': totals.totalAmount,
            'netAmount': money( totals.totalAmount )
        };
    }

    /**
     * Sales grouped by product over a date range: what sold, how many, and
     * for how much.
     *
     * Only confirmed sales count — a draft has not happened. The figures come
     * from the lines themselves (name snapshotted at the time of sale, amount
     * as billed), so a renamed or deleted product still reports correctly.
     * @param { Object } query - shop, from, to | date, search, limit, skip
     * @returns { Promise<Object> } rows plus the window's totals
     */
    async salesReport( query ) {
        if ( !query.shop ) {
            throw new CalmError(
                'VALIDATION_ERROR', 'A sales report needs a shop.'
            );
        }
        const { from, to } = readRange( query );
        const shop = asId( query.shop );
        const skip = query.skip ? Number( query.skip ) : 0;
        const limit = query.limit ? Number( query.limit ) : 500;

        const grouped = await this.model.aggregate( [
            {
                '$match': {
                    'shop': shop,
                    'status': 'confirmed',
                    'date': { '$gte': from, '$lt': endOfDayExclusive( to ) }
                }
            },
            { '$unwind': '$items' },
            {
                '$group': {
                    '_id': '$items.product',
                    'name': { '$first': '$items.name' },
                    'qty': { '$sum': '$items.qty' },
                    'amount': { '$sum': '$items.amount' }
                }
            },
            { '$sort': { 'name': 1 } }
        ] );

        // The catalogue gives each row its current MRP and code, and fills a
        // name that was not snapshotted on an old line.
        const ids = grouped.map( ( r ) => r._id ).filter( Boolean );
        let byId = new Map();
        if ( ids.length ) {
            const found = await mongoose.model( 'product' )
                .find( { '_id': { '$in': ids } } )
                .select( 'name code mrp' ).lean();
            byId = new Map( found.map( ( p ) => [ String( p._id ), p ] ) );
        }

        let rows = grouped.map( ( r ) => {
            const fromDb = byId.get( String( r._id ) );
            return {
                'product': r._id,
                'name': r.name || ( fromDb && fromDb.name ) || '—',
                'code': fromDb && fromDb.code,
                'mrp': fromDb && typeof fromDb.mrp === 'number' ? fromDb.mrp : null,
                'qty': r.qty,
                'amount': round2( r.amount ),
                // What a bottle actually sold for on average over the range.
                'avgMrp': r.qty ? round2( r.amount / r.qty ) : 0
            };
        } );

        // Always A–Z by product name, case-insensitive. Names filled from the
        // catalogue above can land anywhere, so sort after the fill.
        rows.sort( ( a, b ) => a.name.localeCompare( b.name, 'en', { 'sensitivity': 'base' } ) );

        // A plain name search over the grouped rows, so the report can be
        // narrowed to one product without another query.
        if ( query.search ) {
            const term = String( query.search ).trim().toLowerCase();
            if ( term ) {
                rows = rows.filter(
                    ( r ) => r.name.toLowerCase().includes( term )
                        || ( r.code && String( r.code ).toLowerCase().includes( term ) )
                );
            }
        }

        const totals = rows.reduce(
            ( acc, r ) => ( {
                'qty': acc.qty + r.qty,
                'amount': round2( acc.amount + r.amount )
            } ),
            { 'qty': 0, 'amount': 0 }
        );
        const totalCount = rows.length;

        return {
            'from': from,
            'to': to,
            'rows': rows.slice( skip, skip + limit ),
            'totalCount': totalCount,
            'hasNext': skip + limit < totalCount,
            'totals': totals
        };
    }

    /**
     * Sales rolled up per calendar day over a range: how many bottles went
     * out, for how much, and how the takings split across QR, card, expense
     * and cash. One row per day that had a confirmed sale, oldest first.
     *
     * Quantities and amounts are summed from the lines; the takings are summed
     * from each sale's single payment, so a sale with many lines still counts
     * its payment once. Days are read in UTC, matching the stock report.
     * @param { Object } query
     */
    async salesSummary( query ) {
        if ( !query.shop ) {
            throw new CalmError(
                'VALIDATION_ERROR', 'A sales summary needs a shop.'
            );
        }
        const { from, to } = readRange( query );
        const shop = asId( query.shop );
        const skip = query.skip ? Number( query.skip ) : 0;
        const limit = query.limit ? Number( query.limit ) : 500;
        const utc = { 'timezone': 'UTC' };

        const grouped = await this.model.aggregate( [
            {
                '$match': {
                    'shop': shop,
                    'status': 'confirmed',
                    'date': { '$gte': from, '$lt': endOfDayExclusive( to ) }
                }
            },
            // Per-sale figures first: line totals from the items, takings from
            // the one payment, so unwinding never multiplies the takings.
            {
                '$project': {
                    'y': { '$year': { 'date': '$date', ...utc } },
                    'm': { '$month': { 'date': '$date', ...utc } },
                    'd': { '$dayOfMonth': { 'date': '$date', ...utc } },
                    'bottles': { '$sum': '$items.qty' },
                    'amount': { '$sum': '$items.amount' },
                    'cash': { '$ifNull': [ '$payment.cash', 0 ] },
                    'qr': { '$ifNull': [ '$payment.qr', 0 ] },
                    'card': { '$ifNull': [ '$payment.card', 0 ] },
                    'expense': { '$ifNull': [ '$payment.expense', 0 ] }
                }
            },
            {
                '$group': {
                    '_id': { 'y': '$y', 'm': '$m', 'd': '$d' },
                    'bottles': { '$sum': '$bottles' },
                    'amount': { '$sum': '$amount' },
                    'cash': { '$sum': '$cash' },
                    'qr': { '$sum': '$qr' },
                    'card': { '$sum': '$card' },
                    'expense': { '$sum': '$expense' }
                }
            },
            { '$sort': { '_id.y': 1, '_id.m': 1, '_id.d': 1 } }
        ] );

        const pad = ( n ) => String( n ).padStart( 2, '0' );
        const rows = grouped.map( ( r ) => ( {
            'date': dayjs.utc(
                `${ r._id.y }-${ pad( r._id.m ) }-${ pad( r._id.d ) }`
            ).toDate(),
            'bottles': r.bottles,
            'amount': round2( r.amount ),
            'qr': round2( r.qr ),
            'card': round2( r.card ),
            'expense': round2( r.expense ),
            'cash': round2( r.cash )
        } ) );

        const totals = rows.reduce(
            ( acc, r ) => ( {
                'bottles': acc.bottles + r.bottles,
                'amount': round2( acc.amount + r.amount ),
                'qr': round2( acc.qr + r.qr ),
                'card': round2( acc.card + r.card ),
                'expense': round2( acc.expense + r.expense ),
                'cash': round2( acc.cash + r.cash )
            } ),
            {
                'bottles': 0, 'amount': 0, 'qr': 0,
                'card': 0, 'expense': 0, 'cash': 0
            }
        );
        const totalCount = rows.length;

        return {
            'from': from,
            'to': to,
            'rows': rows.slice( skip, skip + limit ),
            'totalCount': totalCount,
            'hasNext': skip + limit < totalCount,
            'totals': totals
        };
    }

    /** Create a sale. Always a draft — no stock leaves yet. */
    async insert( data ) {
        const payload = { ...data };
        assertNotFutureDate( payload.date, 'sale' );
        const totals = await this.normaliseItems(
            payload.items, payload.shop, payload
        );
        payload.items = totals.items;
        Object.assign( payload, this.bill( totals ) );
        const paid = this.payment( payload );
        if ( paid ) payload.payment = paid;
        payload.status = 'draft';
        return super.insert( payload );
    }

    /**
     * Edit a sale — a draft, or a confirmed one.
     *
     * A confirmed sale has already taken stock out, and an admin still has to
     * be able to correct it: change a quantity either way, remove a line, add
     * one, or move the bill to another date. The edit is applied and the stock
     * is worked out again in one transaction, for every product either version
     * of the bill mentions and on both dates — so a line dropped from the bill
     * has its bottles put back, and correcting a June bill in August repairs
     * June's figures too. A correction that would oversell is refused, which
     * rolls the whole thing back.
     */
    async update( id, data ) {
        // The lines and the date come along so the stock side knows what this
        // bill used to say.
        const current = await this.model.findById( id )
            .select( 'status shop date items totalAmount' )
            .lean();
        if ( !current ) {
            throw new CalmError( 'NOT_FOUND_ERROR', 'Sale not found.' );
        }
        const payload = { ...data };
        assertNotFutureDate( payload.date, 'sale' );
        if ( payload.items !== undefined ) {
            const totals = await this.normaliseItems(
                payload.items, current.shop, payload
            );
            payload.items = totals.items;
            Object.assign( payload, this.bill( totals ) );
        }
        const paid = this.payment( payload );
        if ( paid ) payload.payment = paid;

        if ( current.status !== 'confirmed' ) {
            return super.update( id, payload );
        }

        if ( payload.items !== undefined && !payload.items.length ) {
            throw new CalmError(
                'VALIDATION_ERROR',
                'A confirmed sale cannot be left with no lines. '
                + 'Unconfirm it first.'
            );
        }

        const session = await mongoose.startSession();
        try {
            let out = null;
            await session.withTransaction( async () => {
                const saved = await this.model.findByIdAndUpdate(
                    id,
                    { ...payload },
                    {
                        'new': true,
                        'runValidators': true,
                        'context': 'query',
                        session
                    }
                );
                if ( !saved ) {
                    throw new CalmError( 'NOT_FOUND_ERROR', 'Sale not found.' );
                }
                const onHand = await stockEngine.recalc( {
                    'shop': saved.shop,
                    ...stockEngine.footprint( current, saved )
                }, session );
                this.assertNotOversold( saved, onHand );
                out = {
                    'data': this.parseObj( saved ),
                    'recalculated': onHand.size
                };
            } );
            return out;
        } finally {
            await session.endSession();
        }
    }

    /** Only drafts can be deleted; a confirmed sale is a stock record. */
    async delete( id ) {
        const current = await this.model.findById( id ).select( 'status' ).lean();
        if ( current && current.status === 'confirmed' ) {
            throw new CalmError(
                'VALIDATION_ERROR',
                'This sale is confirmed and can no longer be deleted. '
                + 'Unconfirm it first, which puts the stock back.'
            );
        }
        return super.delete( id );
    }

    /**
     * Refuse a sale that leaves a product below zero.
     *
     * Checked against the figures the recalculation just produced, not the
     * stock before it: inside the transaction the sale is already counted, so
     * this is the stock that would actually result. Throwing rolls the whole
     * thing back, which is why it is safe to check afterwards.
     * @param { Object } sale - the saved document
     * @param { Map<string, number> } onHand - what recalc worked out
     */
    assertNotOversold( sale, onHand ) {
        const short = [];
        ( sale.items || [] ).forEach( ( it ) => {
            const left = onHand.get( String( it.product ) );
            if ( left !== undefined && left < 0 ) {
                short.push( `${ it.name || 'product' } would go to ${ left }` );
            }
        } );
        if ( short.length ) {
            throw new CalmError(
                'VALIDATION_ERROR',
                `Not enough stock: ${ [ ...new Set( short ) ].join( '; ' ) }.`
            );
        }
    }

    /**
     * Confirm a draft, which is what takes its bottles off the shelf: the sale
     * becomes confirmed and the stock for its products on its date is worked
     * out again.
     *
     * The status is claimed first with a conditional update, so two clicks
     * cannot take the same stock out twice. Everything runs in one
     * transaction, and a line that would oversell aborts all of it.
     * @param { string } id
     * @param { string } [userId]
     */
    async confirm( id, userId ) {
        const session = await mongoose.startSession();
        try {
            let out = null;
            await session.withTransaction( async () => {
                const claimed = await this.model.findOneAndUpdate(
                    { '_id': id, 'status': 'draft' },
                    {
                        '$set': {
                            'status': 'confirmed',
                            'confirmedAt': dayjs().toDate(),
                            'confirmedBy': userId
                        }
                    },
                    { 'new': true, session }
                );

                if ( !claimed ) {
                    const exists = await this.model.findById( id )
                        .select( 'status' ).session( session ).lean();
                    if ( !exists ) {
                        throw new CalmError( 'NOT_FOUND_ERROR', 'Sale not found.' );
                    }
                    throw new CalmError(
                        'VALIDATION_ERROR', 'This sale is already confirmed.'
                    );
                }

                if ( !claimed.items.length ) {
                    throw new CalmError(
                        'VALIDATION_ERROR',
                        'Add at least one product before confirming.'
                    );
                }

                const onHand = await stockEngine.recalc( {
                    'shop': claimed.shop,
                    ...stockEngine.footprint( null, claimed )
                }, session );
                this.assertNotOversold( claimed, onHand );

                out = {
                    'data': this.parseObj( claimed ),
                    'destocked': onHand.size,
                    'totalQty': claimed.totalQty
                };
            } );
            return out;
        } finally {
            await session.endSession();
        }
    }

    /**
     * Take a confirmed sale back to draft and put the stock back: once it is a
     * draft the stock calculation stops counting it, so its products are
     * simply worked out again.
     * @param { string } id
     * @param { string } [userId]
     */
    async unconfirm( id, userId ) {
        const session = await mongoose.startSession();
        try {
            let out = null;
            await session.withTransaction( async () => {
                const claimed = await this.model.findOneAndUpdate(
                    { '_id': id, 'status': 'confirmed' },
                    {
                        '$set': { 'status': 'draft', 'updatedBy': userId },
                        '$unset': { 'confirmedAt': 1, 'confirmedBy': 1 }
                    },
                    { 'new': true, session }
                );
                if ( !claimed ) {
                    const exists = await this.model.findById( id )
                        .select( 'status' ).session( session ).lean();
                    if ( !exists ) {
                        throw new CalmError( 'NOT_FOUND_ERROR', 'Sale not found.' );
                    }
                    throw new CalmError(
                        'VALIDATION_ERROR', 'This sale is not confirmed.'
                    );
                }
                const onHand = await stockEngine.recalc( {
                    'shop': claimed.shop,
                    ...stockEngine.footprint( null, claimed )
                }, session );
                out = {
                    'data': this.parseObj( claimed ),
                    'restocked': onHand.size
                };
            } );
            return out;
        } finally {
            await session.endSession();
        }
    }
}

module.exports = { SaleService };
